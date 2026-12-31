"""services/mock_exam_service.py — 4-skill mock exam orchestration (Phase 1).

The sitting is the cross-skill coordinator. This service owns:

  - create_sitting   — open a sitting (window + cohort gate; one active per user)
  - advance_section  — ADMIN advances the shared exam clock to the next section
  - attach_attempt   — bind a domain attempt to the sitting (both directions)
  - submit_section   — collect one section (listening/reading/writing) for a sitting
  - record_speaking  — attach the (decoupled) speaking sessions
  - is_sealed        — the hook domain submit/review endpoints check

Student work stays canonical in its own domain table (reading_test_attempts /
listening_test_attempts / writing_essays / sessions). This service never
duplicates answers — it only binds ids and drives the status machine.

SEQUENTIAL model (2026-07-12, supersedes the all-at-once model from mig 150):
the three seated sections open ONE AT A TIME, gated by the admin —
Listening → (admin sees all submitted, opens Reading) → Reading → (admin opens
Writing) → Writing. Each section has its own SERVER-authoritative start
timestamp on the EXAM (one shared classroom clock, not one per student) and a
fixed duration (Listening = audio length + buffer; Reading/Writing = admin-set
minutes). There is no early manual submit — a section is collected only when
its own clock reaches zero (client auto-submit) or, as a stragglers safety
net, when the admin advances past it (`_force_collect_section`).

Speaking is decoupled from LRW: it may be taken before or after the seated flow,
anytime within the exam window. `_reconcile_terminal` flips the sitting to
`all_submitted` (and creates the review) once BOTH the LRW mạch and speaking are
in — regardless of order.
"""

from __future__ import annotations

import logging
import math
import re
import threading
import time
from datetime import datetime, timedelta, timezone
from typing import Any, Optional
from uuid import UUID

from config import settings
from database import supabase_admin
from services import mock_exam_modes
from services.errors import clip_user_value
from services.writing_word_count import writing_word_count
from services.listening_test_grader import (
    has_band_table as listening_has_band_table,
    scored_question_count,
    score_mode,
    self_check_count,
)
from services.reading_test_grader import has_band_table as reading_has_band_table

logger = logging.getLogger(__name__)

# The seated block now runs SEQUENTIALLY, admin-gated, in this fixed order.
# Speaking is decoupled (not part of this sequence).
_LRW_ORDER = ("listening", "reading", "writing")
_SUBMITTED_COL = {s: f"{s}_submitted_at" for s in _LRW_ORDER}
# LRW sections backed by a domain attempt (writing is native — no attempt row).
# (link column on the sitting, domain attempt table, exam's configured-test column)
_SECTION_ATTEMPT = {
    "listening": ("listening_attempt_id", "listening_test_attempts", "listening_test_id"),
    "reading":   ("reading_attempt_id",   "reading_test_attempts",   "reading_test_id"),
}
# Default fallback if a listening test's audio duration is unknown (should not
# happen for a published test, but a mock must never divide by/anchor on None).
_DEFAULT_LISTENING_MINUTES = 30
# Mục 1270 (D-1665): 10 seconds shorter than fn_mock_section_valid's 120s buffer
# so the client's final save fired at 0:00 still lands inside the DB window.
_LISTENING_BUFFER_SECONDS = 110
# No early manual submit: submit_section rejects unless the section's shared
# clock has (about) run out. A few seconds of grace absorbs the gap between
# the client's local tick hitting 0 and the request actually landing.
_EARLY_SUBMIT_GRACE_SECONDS = 5
# Student runners poll the shared collection marker every 8 seconds, then may
# need up to 3 seconds to drain an embedded player's debounced requests.  Keep
# the server-side sweep behind a larger bounded window; acknowledged clients
# release the wait immediately, while closed/offline tabs cannot block a room
# forever.
_COLLECTION_FLUSH_GRACE_SECONDS = 15.0
_COLLECTION_FLUSH_POLL_SECONDS = 0.25
# Statuses from which _reconcile_terminal may still advance the sitting.
# Once an admin has claimed (under_review) or beyond, we never downgrade.
_PRE_REVIEW = {
    "registered", "lrw_in_progress", "lrw_submitted", "speaking_pending",
}


# ── Errors ────────────────────────────────────────────────────────────


class MockExamError(Exception):
    """Base for mock-exam orchestration errors."""


class NotFoundError(MockExamError):
    """Exam or sitting not found."""


class WindowClosedError(MockExamError):
    """Attempt to enter outside the exam's open_from/open_until window."""


class NotEligibleError(MockExamError):
    """User is not in the exam's restricted cohort."""


class SittingConflictError(MockExamError):
    """State-machine transition not allowed from the current status."""


class WritingDraftMovedError(SittingConflictError):
    """Another device saved a newer Writing draft before this write landed."""

    def __init__(self, writing_submission: dict | None):
        super().__init__(
            "Có bản nháp Writing mới hơn từ thiết bị khác — hãy tải lại trước khi lưu."
        )
        ws = writing_submission if isinstance(writing_submission, dict) else {}
        task1 = ws.get("task1") if isinstance(ws.get("task1"), dict) else None
        task2 = ws.get("task2") if isinstance(ws.get("task2"), dict) else None
        self.saved_at = task1.get("submitted_at") if task1 else None
        self.writing_submission = {"task1": task1, "task2": task2}

    def to_detail(self) -> dict:
        return {
            "code": "writing_draft_moved",
            "message": str(self),
            "saved_at": self.saved_at,
            "writing_submission": self.writing_submission,
        }


_UNSET = object()


class DuplicateExamCodeError(MockExamError):
    """An exam already owns the requested unique code."""


class AudienceUnavailableError(MockExamError):
    """The audience list (``mock_exam_audiences``) could not be read. The
    learner routes answer 503: never an open gate, never a 500."""


class LiveEditCheckUnavailableError(MockExamError):
    """Could not count active/worked sittings before a guarded exam edit (HTTP 503)."""


class SittingLookupUnavailableError(MockExamError):
    """A sitting lookup failed while resolving a concurrent open race.
    The learner routes answer 503 instead of mapping to 400 (mục 908)."""


_AUDIENCE_UNAVAILABLE_MESSAGE = "Chưa đọc được danh sách thí sinh của kỳ thi. Bạn thử lại sau ít phút."


def _audience_read(build):
    """Run one audience query; any failure is AudienceUnavailableError."""
    try:
        return build()
    except Exception as exc:  # noqa: BLE001 — re-raised as a typed error
        logger.warning("[mock-exams] audience read failed: %s", exc.__class__.__name__)
        raise AudienceUnavailableError(_AUDIENCE_UNAVAILABLE_MESSAGE) from exc


# ── Helpers ───────────────────────────────────────────────────────────


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _is_unique_violation(exc: Exception) -> bool:
    """Recognize PostgREST/Postgres unique violations without prose matching."""
    if str(getattr(exc, "code", "")) == "23505":
        return True
    if exc.args and isinstance(exc.args[0], dict):
        if str(exc.args[0].get("code", "")) == "23505":
            return True
    return bool(re.search(r"\b23505\b", str(exc)))


def _now_iso() -> str:
    return _now().isoformat()


def _parse_ts(value) -> Optional[datetime]:
    """Parse a Supabase ISO timestamp (may end in 'Z') to aware UTC."""
    if not value:
        return None
    if isinstance(value, datetime):
        return value if value.tzinfo else value.replace(tzinfo=timezone.utc)
    text = str(value).replace("Z", "+00:00")
    try:
        dt = datetime.fromisoformat(text)
    except ValueError:
        return None
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def _retake_assignments_by_exam(user_id: str) -> dict[str, dict]:
    """Assignments (keyed by exam_id str) for this user that are currently
    inside their window (locked out before open_from / after open_until)."""
    rows = supabase_admin.table("mock_exam_assignments").select(
        "exam_id, open_from, open_until, skills",
    ).eq("user_id", str(user_id)).execute().data or []
    now = _now()
    out: dict[str, dict] = {}
    for a in rows:
        of, ou = _parse_ts(a.get("open_from")), _parse_ts(a.get("open_until"))
        if of and now < of:
            continue
        if ou and now > ou:
            continue
        out[str(a["exam_id"])] = a
    return out


def list_open_exams_context(user_id: str) -> dict:
    """Open exams plus the single-read assignment/audience context used to
    decide them, so callers like ``student_tests.build_assigned_exams`` do not
    re-query ``mock_exam_assignments`` or ``mock_exam_audiences``."""
    resp = supabase_admin.table("mock_exams").select(
        "id, code, title, total_minutes, cohort_id, review_sla_days, "
        "exam_mode, is_open, active_section",
    ).eq("status", "published").execute()
    assignments_by_exam = _retake_assignments_by_exam(user_id)
    # FR-014 (flag on): an exam with audience rows is listed only for a
    # selected learner on its list; the others keep the gates below.
    audience_enabled = audiences_learner_enabled()
    audience_exams: set = set()
    my_audience: dict = {}
    if audience_enabled:
        audience_exams = _exams_with_audience([e["id"] for e in (resp.data or [])])
        my_audience = _audience_rows_for_user(user_id) if audience_exams else {}
    audience_by_exam: dict[str, dict] = {
        exam_id: picked
        for exam_id, rows in my_audience.items()
        if (picked := _pick_audience(rows)) is not None
    }
    # C3 — the student may only be seated at one exam at a time. Report WHICH
    # sitting is holding them rather than letting them press a button that will
    # only 409: the entry page can then send them back to the exam they are
    # actually in the middle of.
    live = live_sitting_for_user(user_id)
    out = []
    # Kỳ học viên có tên trong danh sách nhưng lúc này chưa vào được, hoặc đã
    # đóng: trang Thi thử báo trước giờ thi, màn vào thi không dùng.
    named_not_open: list[dict] = []
    mine_exam_id = str(live["mock_exam_id"]) if live else None
    my_cohort_ids: set[str] | None = None
    for e in (resp.data or []):
        # A student's OWN in-progress exam always stays listed, even once it
        # fails the new-entry gates. The admin closing the live toggle to block
        # late entrants (or a retake window lapsing) would otherwise drop the
        # exam from the list BEFORE my_sitting_id could be attached — so the
        # entry page showed the empty state instead of the resume link it
        # promises, to precisely the student who is mid-exam
        # (Codex review, PR #841). Only ever relaxes the gate for the one
        # person who already has a sitting on that exam.
        eid = str(e["id"])
        is_mine = mine_exam_id is not None and eid == mine_exam_id
        if eid in audience_exams:
            aud_row = audience_by_exam.get(eid)
            if not is_mine:
                if aud_row is None:
                    continue
                if is_retake(e):
                    if not _audience_window_open(aud_row):
                        named_not_open.append(e)
                        continue
                elif not e.get("is_open") or (e.get("active_section") or "not_started") == "done":
                    named_not_open.append(e)
                    continue
        elif is_retake(e):
            if eid not in assignments_by_exam and not is_mine:
                continue
        elif not is_mine:
            if not e.get("is_open"):
                continue
            # A finished exam has no section left to open, so entering it can
            # only produce a dead `registered` row that holds the student's one
            # live seat. Belt and braces with the same gate in create_sitting:
            # this stops the button from ever being shown.
            if (e.get("active_section") or "not_started") == "done":
                continue
            if e.get("cohort_id"):
                # Mục 857 · D-1091: resolve the learner's active cohorts once per call.
                if my_cohort_ids is None:
                    my_cohort_ids = _active_cohort_ids_for_user(user_id)
                if str(e["cohort_id"]) not in my_cohort_ids:
                    continue
        row = {k: v for k, v in e.items()
               if k not in ("cohort_id", "is_open", "active_section")}
        blocked = bool(live and str(live.get("mock_exam_id")) != eid)
        row["blocked_by_sitting_id"] = str(live["id"]) if blocked else None
        # Their own in-progress sitting on THIS exam — the entry page turns the
        # button into "tiếp tục" instead of "bắt đầu".
        row["my_sitting_id"] = (
            str(live["id"]) if live and str(live.get("mock_exam_id")) == eid else None
        )
        out.append(row)
    return {
        "open_rows": out,
        "assignments_by_exam": assignments_by_exam,
        "audience_enabled": audience_enabled,
        "audience_exams": audience_exams,
        "audience_by_exam": audience_by_exam,
        "named_not_open": named_not_open,
    }


def list_open_exams(user_id: str) -> list[dict]:
    """Exams the student can enter right now — powers the full-test entry page
    (card metadata only, no content). Sequential: published + live-open +
    cohort-eligible. Retake: published + the student has an assignment inside
    its window (no cohort / no shared is_open)."""
    return list_open_exams_context(user_id)["open_rows"]


_BAND_SKILLS = ("listening", "reading", "writing", "speaking")


def overall_readiness(final_bands: Optional[dict]) -> dict:
    """G02-T05 (FR-02-004): whether a student surface may draw the Overall.

    `banded_skill_count` counts the four skills that carry a final band;
    `overall_min_skills` is MOCK_OVERALL_MIN_SKILLS, floored at 1 and capped at
    4. Display-only — the stored `final_bands.overall` is left as it is."""
    fb = final_bands or {}
    banded = sum(1 for s in _BAND_SKILLS if fb.get(s) is not None)
    try:
        need = int(settings.MOCK_OVERALL_MIN_SKILLS)
    except (TypeError, ValueError):
        need = len(_BAND_SKILLS)
    return {
        "overall_min_skills": min(len(_BAND_SKILLS), max(1, need)),
        "banded_skill_count": banded,
    }


_PUBLIC_SITTING_KEYS = (
    "sitting_id",
    "mock_exam_id",
    "code",
    "title",
    "status",
    "released",
    "overall",
    "released_at",
    "overall_min_skills",
    "banded_skill_count",
)


def list_my_sittings_context(user_id: str) -> list[dict]:
    """Caller's own mock sittings including internal fields needed by
    ``student_tests.build_assigned_exams`` (``assigned_skills`` and
    ``writing_not_applicable_at``). Voided sittings are excluded; newest first."""
    rows = (supabase_admin.table("mock_exam_sittings")
            .select("id, mock_exam_id, status, created_at, assigned_skills, writing_not_applicable_at")
            .eq("user_id", str(user_id)).neq("status", "void")
            .order("created_at", desc=True).execute()).data or []
    if not rows:
        return []
    exam_ids = list({r["mock_exam_id"] for r in rows if r.get("mock_exam_id")})
    exams: dict = {}
    if exam_ids:
        er = (supabase_admin.table("mock_exams").select("id, code, title")
              .in_("id", exam_ids).execute()).data or []
        exams = {e["id"]: e for e in er}
    released_ids = [r["id"] for r in rows if r.get("status") == "released"]
    reviews: dict = {}
    if released_ids:
        rv = (supabase_admin.table("mock_exam_reviews")
              .select("sitting_id, final_bands, released_at")
              .in_("sitting_id", released_ids).execute()).data or []
        reviews = {x["sitting_id"]: x for x in rv}
    out = []
    for r in rows:
        ex = exams.get(r.get("mock_exam_id"), {})
        rvw = reviews.get(r["id"], {})
        fb = rvw.get("final_bands") or {}
        released = r.get("status") == "released"
        out.append({
            "sitting_id":                r["id"],
            "mock_exam_id":              r.get("mock_exam_id"),
            "code":                      ex.get("code"),
            "title":                     ex.get("title"),
            "status":                    r.get("status"),
            "assigned_skills":           r.get("assigned_skills"),
            "writing_not_applicable_at": r.get("writing_not_applicable_at"),
            "released":                  released,
            "overall":                   fb.get("overall") if released else None,
            "released_at":               rvw.get("released_at"),
            **overall_readiness(fb if released else None),
        })
    return out


def list_my_sittings(user_id: str) -> list[dict]:
    """The caller's own mock sittings — powers the student home: what to resume
    and which results are RELEASED. A released sitting carries its overall band +
    released_at (from the review) so the home can show a result tile without a
    second fetch. Voided sittings are excluded; newest first."""
    return [{k: r[k] for k in _PUBLIC_SITTING_KEYS} for r in list_my_sittings_context(user_id)]


def get_published_exam(code: str) -> Optional[dict]:
    resp = supabase_admin.table("mock_exams").select("*").eq(
        "code", code,
    ).eq("status", "published").limit(1).execute()
    return resp.data[0] if resp.data else None


def get_published_exam_by_id(exam_id: str) -> Optional[dict]:
    resp = supabase_admin.table("mock_exams").select("*").eq(
        "id", str(exam_id),
    ).limit(1).execute()
    return resp.data[0] if resp.data else None


def writing_tasks_set(exam: Optional[dict]) -> list[str]:
    """Which Writing tasks carry a prompt ID on the exam row.

    Computed strictly from the prompt IDs on `mock_exams` — never from whether
    the prompt row itself can currently be read (a dangling ID still counts as
    set). Returns ``[]`` when `exam` is missing or both prompt IDs are empty;
    callers decide fallback policy (room state keeps ``[]``, TRF falls back to
    both tasks with a warning log).
    """
    if not exam:
        return []
    tasks: list[str] = []
    for task, col in (("task1", "writing_task1_prompt_id"), ("task2", "writing_task2_prompt_id")):
        val = exam.get(col)
        if val and (not isinstance(val, str) or val.strip()):
            tasks.append(task)
    return tasks


def get_exam_content_for_sitting(sitting: dict) -> dict:
    """Resolve the content refs the frontend runner needs to launch each section.

    Reading pages link by the reading test CODE (reading_tests.test_id), listening
    by the listening test UUID — this bridges the FK ids stored on mock_exams to
    the values the existing runner pages expect in their URL. Writing returns the
    two prompt texts for the native writing step.
    """
    exam = get_published_exam_by_id(sitting["mock_exam_id"]) or {}
    assigned = sitting.get("assigned_skills")
    available = set(assigned) if assigned is not None else {*_LRW_ORDER, "speaking"}
    out: dict = {
        "exam_title": exam.get("title"),
        "listening_test_id": exam.get("listening_test_id") if "listening" in available else None,
        "reading_test_code": None,
        "writing_task1": None,
        "writing_task2": None,
        "writing_tasks_set": writing_tasks_set(exam) if "writing" in available else [],
        # Mục 847 (D-1075): NEVER leak speaking_topic_set (topics or snapshotted
        # questions) to learners before Speaking starts.
        "speaking_topic_set": {},
        "has_speaking": "speaking" in available,
        "total_minutes": exam.get("total_minutes") or 150,
        "active_section": exam.get("active_section") or "not_started",
        "reading_minutes": exam.get("reading_minutes") or 60,
        "writing_minutes": exam.get("writing_minutes") or 60,
        "review_sla_days": exam.get("review_sla_days"),
    }
    if "reading" in available and exam.get("reading_test_id"):
        r = supabase_admin.table("reading_tests").select("test_id, title").eq(
            "id", str(exam["reading_test_id"]),
        ).limit(1).execute()
        if r.data:
            out["reading_test_code"] = r.data[0].get("test_id")
            out["reading_title"] = r.data[0].get("title")
    for slot, col in (("writing_task1", "writing_task1_prompt_id"),
                      ("writing_task2", "writing_task2_prompt_id")):
        if "writing" in available and exam.get(col):
            p = supabase_admin.table("writing_prompts").select(
                "id, task_type, prompt_text, title, prompt_image_url",
            ).eq("id", str(exam[col])).limit(1).execute()
            if p.data:
                out[slot] = p.data[0]
    return out


def get_sitting(sitting_id: UUID | str) -> Optional[dict]:
    resp = supabase_admin.table("mock_exam_sittings").select("*").eq(
        "id", str(sitting_id),
    ).limit(1).execute()
    return resp.data[0] if resp.data else None


def sittings_in_exam(exam_id: UUID | str, sitting_ids) -> set:
    """The subset of `sitting_ids` that really belongs to `exam_id`.

    A per-exam roster action must not reach into another exam's work — the
    exam_id in the path is the admin's stated scope, so a sitting from outside it
    arrived via a stale tab or a hand-made call, not the roster. writing/bulk-grade
    has always enforced this per row; the bulk claim/band/release routes take the
    set in ONE query instead of one per id.
    """
    ids = [str(s) for s in sitting_ids]
    if not ids:
        return set()
    resp = supabase_admin.table("mock_exam_sittings").select("id").eq(
        "mock_exam_id", str(exam_id),
    ).in_("id", ids).execute()
    return {str(r["id"]) for r in (resp.data or [])}


def is_sealed(sitting_id: UUID | str) -> bool:
    """The hook domain endpoints call: is this sitting still withholding scores?

    A linked but missing sitting remains sealed until its binding is resolved.
    """
    sitting = get_sitting(sitting_id)
    if not sitting:
        return True
    return bool(sitting.get("sealed"))


def sealed_sitting_ids(sitting_ids, *, db=None) -> set[str]:
    """Batch fail-closed seal check for history/dashboard sitting IDs.

    Queries ``mock_exam_sittings`` once with ``IN (...)`` instead of issuing one
    query per sitting. Any linked sitting whose row is missing, unreadable, or
    does not explicitly carry ``sealed is False`` stays sealed.
    """
    ids = sorted({str(s) for s in (sitting_ids or []) if s is not None and str(s).strip()})
    if not ids:
        return set()
    client = db if db is not None else supabase_admin
    try:
        resp = (
            client.table("mock_exam_sittings")
            .select("id, sealed")
            .in_("id", ids)
            .execute()
        )
        rows = resp.data or []
        unsealed = {
            str(row["id"])
            for row in rows
            if isinstance(row, dict) and row.get("id") is not None and row.get("sealed") is False
        }
    except Exception:
        return set(ids)
    return {sid for sid in ids if sid not in unsealed}


def load_sitting_visibility_by_id(
    sitting_ids,
    *,
    db=None,
) -> dict[str, dict]:
    """Batch-read ``id, mock_exam_id, sealed, status`` for ``mock_exam_sittings``.

    Raises on read error so callers can fail closed and report lookup failure
    explicitly instead of returning partial counts.
    """
    ids = sorted({str(s).strip() for s in (sitting_ids or []) if s is not None and str(s).strip()})
    if not ids:
        return {}
    client = db if db is not None else supabase_admin
    out: dict[str, dict] = {}
    for batch_start in range(0, len(ids), 200):
        batch = ids[batch_start:batch_start + 200]
        rows = (
            client.table("mock_exam_sittings")
            .select("id,mock_exam_id,sealed,status")
            .in_("id", batch)
            .execute().data
        ) or []
        for row in rows:
            if isinstance(row, dict) and row.get("id") is not None:
                out[str(row["id"])] = row
    return out


def is_sitting_result_visible(sitting: dict | None) -> bool:
    """True only when a sitting row exists, has ``sealed is False``, and is not void."""
    if not isinstance(sitting, dict):
        return False
    if sitting.get("sealed") is not False:
        return False
    if str(sitting.get("status") or "").strip().lower() == "void":
        return False
    return True


_DEFAULT_IS_SEALED = is_sealed
_DEFAULT_SEALED_SITTING_IDS = sealed_sitting_ids


def resolve_sealed_sitting_ids_fail_closed(sitting_ids, *, db=None) -> set[str]:
    """Batch fail-closed seal check honoring caller ``db`` overrides and test stubs."""
    import inspect

    ids = sorted({str(s).strip() for s in (sitting_ids or []) if s is not None and str(s).strip()})
    if not ids:
        return set()
    try:
        fn = sealed_sitting_ids
        if fn is _DEFAULT_SEALED_SITTING_IDS:
            return fn(ids, db=db)
        try:
            sig = inspect.signature(fn)
            accepts_db = "db" in sig.parameters or any(
                p.kind == inspect.Parameter.VAR_KEYWORD for p in sig.parameters.values()
            )
        except (TypeError, ValueError):
            accepts_db = False
        raw = fn(ids, db=db) if (db is not None and accepts_db) else fn(ids)
        return {str(s) for s in (raw or set())}
    except Exception:  # noqa: BLE001
        return set(ids)


def is_sitting_sealed_fail_closed(sitting_id, *, db=None) -> bool:
    """Single-sitting fail-closed seal check honoring caller ``db`` overrides and test stubs."""
    if sitting_id is None or not str(sitting_id).strip():
        return False
    sid = str(sitting_id).strip()
    try:
        if sealed_sitting_ids is not _DEFAULT_SEALED_SITTING_IDS:
            return sid in resolve_sealed_sitting_ids_fail_closed([sid], db=db)
        if is_sealed is not _DEFAULT_IS_SEALED:
            return bool(is_sealed(sid))
        return sid in sealed_sitting_ids([sid], db=db)
    except Exception:  # noqa: BLE001
        return True


_SEALED_SESSION_BAND_COLS = ("overall_band", "band_fc", "band_lr", "band_gra", "band_p")


def redact_sealed_session_rows(rows, sealed_sittings: set[str]) -> None:
    """In-place redaction of graded band fields for rows linked to sealed sittings."""
    if not rows or not sealed_sittings:
        return
    for row in rows:
        sid = row.get("sitting_id")
        if sid and str(sid) in sealed_sittings:
            row["results_sealed"] = True
            for band_col in _SEALED_SESSION_BAND_COLS:
                if band_col in row:
                    row[band_col] = None


# C3 — statuses that mean "this student is ACTIVELY SEATED right now".
# Deliberately NOT speaking_pending: that state waits on a viva appointment and
# can legitimately last days, so blocking on it would lock a student out of an
# unrelated exam for a week over something that is not a conflict at all.
_LIVE_STATUSES = ("registered", "lrw_in_progress")


def live_sitting_for_user(user_id: str, exclude_exam_id=None) -> Optional[dict]:
    """The student's currently-seated sitting, if any (optionally ignoring one
    exam's own sitting).

    Fail-open on a lookup error: this gates ENTRY to an exam, and a transient
    DB blip must not stop a legitimately-eligible student from sitting down.
    The partial unique index (mig 162) is the hard backstop underneath.
    """
    try:
        rows = supabase_admin.table("mock_exam_sittings").select(
            "id, mock_exam_id",
        ).eq("user_id", str(user_id)).in_(
            "status", list(_LIVE_STATUSES),
        ).execute().data or []
    except Exception:  # noqa: BLE001
        logger.warning("[mock-exam] live-sitting lookup failed for user=%s", user_id)
        return None
    for r in rows:
        if exclude_exam_id and str(r.get("mock_exam_id")) == str(exclude_exam_id):
            continue
        return r
    return None


# EVERY column on mock_exam_sittings that can carry, or point at, student work.
# ONE list, because this is the input to an automatic VOID: anything missing
# here is a paper that gets destroyed. The first version of this check keyed on
# `{section}_started_at` alone and was blind for the mode it targets —
# start_section() is RETAKE-ONLY, so a SEQUENTIAL student's section clock lives
# on the EXAM row and their sitting stays `registered` with every one of those
# columns null until they submit. A student mid-exam with a bound attempt and 30
# answers matched "no work" (Codex adversarial review, 2026-07-26).
_WORK_BEARING_COLS = (
    "lrw_started_at",
    "listening_started_at", "reading_started_at", "writing_started_at",
    "listening_submitted_at", "reading_submitted_at", "writing_submitted_at",
    # The real evidence for a SEQUENTIAL student: the runner binds the domain
    # attempt as soon as the section opens, long before anything is submitted.
    "listening_attempt_id", "reading_attempt_id",
    "essay_task1_id", "essay_task2_id",
    "writing_submission",          # the autosaved draft (mig 149)
    "speaking_completed_at", "speaking_session_ids",
)

# The subset the compare-and-set can predicate on. `speaking_session_ids` is
# JSONB NOT NULL DEFAULT '[]' (mig 146), so `.is_(…, "null")` matches NOTHING
# and would silently disable the entire statement — the guard would look
# stricter and do less. Both writers of that column stamp
# speaking_completed_at in the same update (record_speaking / the admin path),
# so the nullable stamp is an exact proxy for it.
_WORK_BEARING_NULLABLE_COLS = tuple(
    c for c in _WORK_BEARING_COLS if c != "speaking_session_ids"
)


_SUBMITTED_COLS = frozenset(
    ("listening_submitted_at", "reading_submitted_at", "writing_submitted_at")
)
_REAL_WORK_COLS = tuple(c for c in _WORK_BEARING_COLS if c not in _SUBMITTED_COLS)
_REAL_WORK_NULLABLE_COLS = tuple(c for c in _REAL_WORK_COLS if c != "speaking_session_ids")


def _is_late_open_at_done(sitting: dict, exam: dict) -> bool:
    """Mục 1274 (D-1670): narrow match for a sequential sitting inserted just
    as the exam transitioned to ``done``, holding earlier submitted stamps but
    still missing at least one assigned section stamp and carrying zero real
    work (and not awaiting Speaking)."""
    if sitting.get("status") != "registered":
        return False
    if is_retake(exam) or (exam.get("active_section") or "not_started") != "done":
        return False
    if _speaking_required(sitting, exam):
        return False
    sections = _sitting_sections(sitting, exam)
    if not sections or all(sitting.get(_SUBMITTED_COL[s]) for s in sections):
        return False
    return not any(sitting.get(c) for c in _REAL_WORK_COLS)


def _is_abandoned(sitting: dict, exam: dict) -> bool:
    """A sitting that can never progress and holds NO work.

    Strict on purpose — this decides whether it is safe to cancel a row without
    an admin looking at it, so every clause has to be about the ABSENCE of work:

      · status still `registered` — never progressed
      · every work-bearing column empty (see _WORK_BEARING_COLS: stamps AND the
        attempt/essay/draft pointers, because for a sequential sitting the
        pointers are the only signal there is) — OR the narrow Mục 1274
        late-open-at-done case (see _is_late_open_at_done)
      · the exam itself is over: a SEQUENTIAL exam walked to `done`

    Deliberately NOT keyed on `is_open`: an invigilator closes the toggle
    mid-session to block late entrants, and a student waiting in the waiting
    room for the next section is registered with nothing started — voiding them
    there would cancel someone who is sitting in the room. `active_section ==
    'done'` is the only unambiguous "this exam is finished" signal.

    Retake is excluded: the reaper already force-collects a retake sitting once
    its window closes, so those retire themselves.
    """
    if sitting.get("status") != "registered":
        return False
    if is_retake(exam) or (exam.get("active_section") or "not_started") != "done":
        return False
    if not any(sitting.get(c) for c in _WORK_BEARING_COLS):
        return True
    return _is_late_open_at_done(sitting, exam)


def _retire_abandoned_sitting(sitting: dict, exam: dict) -> bool:
    """Cancel an abandoned sitting so it stops holding the student's ONE live
    seat. Returns True if this call is the one that retired it.

    WHY THIS EXISTS. Mig 162 (C3) enforces one live sitting per student across
    ALL exams via a partial unique index on status IN
    ('registered','lrw_in_progress'). That turned a previously-harmless leak
    into a lockout: a student who was rostered onto an exam, never opened it,
    and whose exam then finished keeps a `registered` row FOREVER — nothing
    collects it (the advance sweep stamps sections, the reaper only handles
    retake), and from then on every future exam answers "Bạn đang có một bài
    thi chưa hoàn thành. Hãy hoàn thành bài đó trước." — an instruction that
    cannot be followed, because the exam it names ended weeks ago.

    Found in production 2026-07-26: two students blocked from a retake by empty
    `registered` rows on an exam that reached `done` on 2026-07-12.

    Relaxing the Python gate alone would not work — the unique index is the hard
    constraint, so the stale row has to actually stop being `registered`.
    """
    if not _is_abandoned(sitting, exam):
        return False
    late_open = any(sitting.get(c) for c in _SUBMITTED_COLS)
    now = _now_iso()
    audit = {
        **(sitting.get("integrity") or {}),
        "void_reason": "Không tham gia — kỳ thi đã kết thúc (hệ thống tự dọn).",
        "voided_by":   "system",
        "voided_at":   now,
    }
    # COMPARE-AND-SET on every "no work" column, not just on the id. The read
    # above and this write are not atomic, and the one thing that must never
    # happen is cancelling a paper someone is sitting: if any clock started in
    # between, the predicate no longer matches and this is a no-op.
    q = supabase_admin.table("mock_exam_sittings").update({
        "status": "void", "integrity": audit,
    }).eq("id", str(sitting["id"])).eq("status", "registered")
    if late_open:
        for col in _REAL_WORK_NULLABLE_COLS:
            q = q.is_(col, "null")
        for section in _sitting_sections(sitting, exam):
            sub_col = _SUBMITTED_COL[section]
            if not sitting.get(sub_col):
                q = q.is_(sub_col, "null")
    else:
        for col in _WORK_BEARING_NULLABLE_COLS:
            # SAME list as the check above (minus the one column that is never
            # NULL — see the constant). Predicating on a narrower set than
            # _is_abandoned reads would leave the write able to land on a row the
            # check would have spared — the guard has to be enforced by the
            # statement, not only by the branch that leads to it.
            q = q.is_(col, "null")
    try:
        won = q.execute()
    except Exception:  # noqa: BLE001 — cleanup must never break the caller
        logger.exception("[mock-exam] retire failed sitting=%s", sitting["id"])
        return False
    if not won.data:
        return False
    logger.info(
        "[mock-exam] sitting=%s retired — registered with no work on exam=%s "
        "which already finished; it was holding the student's live seat",
        sitting["id"], sitting.get("mock_exam_id"),
    )
    return True


def retire_abandoned_sittings() -> dict:
    """Platform sweep for the above. Cheap: one indexed status filter, then the
    exam rows the survivors point at. Returns {"retired": n}."""
    try:
        rows = _paged(
            lambda: supabase_admin.table("mock_exam_sittings").select("*")
            .eq("status", "registered").order("id")
        )
    except Exception:  # noqa: BLE001
        logger.exception("[mock-exam] abandoned-sitting lookup failed")
        return {"retired": 0}
    exams: dict = {}
    retired = 0
    for row in rows:
        eid = str(row.get("mock_exam_id") or "")
        if not eid:
            continue
        if eid not in exams:
            exams[eid] = get_published_exam_by_id(eid) or {}
        if _retire_abandoned_sitting(row, exams[eid]):
            retired += 1
    if retired:
        logger.info("[mock-exam] retired %d abandoned sitting(s)", retired)
    return {"retired": retired}


# CLASSARCHIVE-0030 research.md §3: a sitting refused because the exam's class
# is archived says so truthfully, not "not in class".
MOCK_CLASS_ENDED_MESSAGE = "Lớp của bạn đã kết thúc — kỳ thi này không còn mở."


def _active_cohort_ids_for_user(user_id: str) -> set[str]:
    """Active (or legacy inactive) classes the learner belongs to; archived ones are not."""
    from services.class_membership_service import active_cohort_ids_for_student

    students = (supabase_admin.table("students").select("id, cohort_id")
                .eq("user_id", str(user_id)).limit(1).execute().data) or []
    if not students:
        return set()
    return {str(cid) for cid in active_cohort_ids_for_student(
        supabase_admin, students[0])}


def _user_in_cohort(user_id: str, cohort_id: str) -> bool:
    return str(cohort_id) in _active_cohort_ids_for_user(user_id)


def _user_in_archived_cohort(user_id: str, cohort_id: str) -> bool:
    """Still an active member, but the class is archived (CLASSARCHIVE-0030 §3).

    Only asked after ``_user_in_cohort`` said no, so the refusal can say the
    class has ended instead of "not in class".
    """
    from services.class_archive_service import archived_cohort_ids
    from services.class_membership_service import active_cohort_ids_for_student

    students = (supabase_admin.table("students").select("id, cohort_id")
                .eq("user_id", str(user_id)).limit(1).execute().data) or []
    if not students:
        return False
    if str(cohort_id) not in active_cohort_ids_for_student(
            supabase_admin, students[0], include_archived=True):
        return False
    return str(cohort_id) in archived_cohort_ids(supabase_admin, [cohort_id])


def _assert_window_open(exam: dict) -> None:
    now = _now()
    open_from = _parse_ts(exam.get("open_from"))
    open_until = _parse_ts(exam.get("open_until"))
    if open_from and now < open_from:
        raise WindowClosedError("Kỳ thi chưa mở.")
    if open_until and now > open_until:
        raise WindowClosedError("Kỳ thi đã đóng.")


def _assert_owner(sitting: dict, user_id: str) -> None:
    if str(sitting.get("user_id")) != str(user_id):
        raise PermissionError("Sitting không thuộc về người dùng này.")


def _assert_prior_section_submitted(sitting: dict, section: str) -> None:
    """Raise unless `section`'s linked domain attempt exists and is submitted.

    Guards the advance transition against fabricating a submission from
    navigation alone (a student calling the next section's start endpoint
    without having actually submitted the prior section)."""
    link_col, table, _ = _SECTION_ATTEMPT.get(section, (None, None, None))
    if not link_col:
        return  # writing has no attempt
    attempt_id = sitting.get(link_col)
    if not attempt_id:
        raise SittingConflictError(
            f"Chưa thể chuyển tiếp: phần {section} chưa được nộp."
        )
    r = supabase_admin.table(table).select("status").eq(
        "id", str(attempt_id),
    ).limit(1).execute()
    if not r.data or r.data[0].get("status") != "submitted":
        raise SittingConflictError(
            f"Chưa thể chuyển tiếp: phần {section} chưa nộp bài."
        )


def _configured_sections(exam: dict) -> list[str]:
    """The seated sequence this exam actually has content for, in order.

    Listening/Reading are skipped if the exam has no test configured for them
    (an LRW-only exam might be reading+writing only, etc.). Writing is part of
    the sequence when at least one prompt is set, whichever slot it sits in."""
    seq = []
    if exam.get("listening_test_id"):
        seq.append("listening")
    if exam.get("reading_test_id"):
        seq.append("reading")
    if exam_has_writing(exam) or not seq:
        seq.append("writing")
    return seq


def exam_has_writing(exam: dict) -> bool:
    """True when this exam runs a Writing section.

    A custom combination may leave Writing out (Listening only, Reading only…),
    so an exam with no prompt has no Writing step. Two rows keep the step:
      · Writing was already opened for the room (exams run before this rule);
      · the row was read without the prompt columns, so nothing is known."""
    if exam.get("writing_task1_prompt_id") or exam.get("writing_task2_prompt_id"):
        return True
    if exam.get("writing_started_at") or exam.get("active_section") == "writing":
        return True
    return "writing_task1_prompt_id" not in exam and "writing_task2_prompt_id" not in exam


def _listening_audio_duration_seconds(test_id) -> Optional[int]:
    if not test_id:
        return None
    r = supabase_admin.table("listening_tests").select(
        "full_audio_duration_seconds",
    ).eq("id", str(test_id)).limit(1).execute()
    if r.data:
        return r.data[0].get("full_audio_duration_seconds")
    return None


def section_duration_seconds(exam: dict, section: str) -> Optional[int]:
    """Public wrapper: full length of a seated section, None for not_started/done.

    The student endpoint returns this alongside time_left so a resuming runner
    can derive ELAPSED and seek the audio to where the room already is.
    """
    if section not in _LRW_ORDER:
        return None
    return _section_duration_seconds(exam, section)


def _section_duration_seconds(exam: dict, section: str) -> int:
    """Fixed duration for one seated section — the shared classroom clock."""
    if section == "listening":
        audio = _listening_audio_duration_seconds(exam.get("listening_test_id"))
        base = audio if audio else _DEFAULT_LISTENING_MINUTES * 60
        return int(base) + _LISTENING_BUFFER_SECONDS
    if section == "reading":
        return int(exam.get("reading_minutes") or 60) * 60
    if section == "writing":
        return int(exam.get("writing_minutes") or 60) * 60
    return 0


def section_time_remaining_seconds(exam: dict, section: str) -> Optional[int]:
    """Seconds left in `section`'s shared countdown, from the SERVER start
    stamped on the exam. None if that section hasn't been opened yet."""
    if section not in _LRW_ORDER:
        return None
    started = _parse_ts(exam.get(f"{section}_started_at"))
    if not started:
        return None
    duration = _section_duration_seconds(exam, section)
    elapsed = (_now() - started).total_seconds()
    return max(0, int(duration - elapsed))


# ── Retake mode (per-student, skill-scoped, self-timed) ────────────────


def is_retake(exam: Optional[dict]) -> bool:
    """True for a self-paced exam under either name (``retake`` before
    migration 446, ``self_paced`` after it; MOCKORG-0086 plan 5.5)."""
    return mock_exam_modes.is_self_paced((exam or {}).get("exam_mode"))


def _sitting_sections(sitting: dict, exam: dict) -> list[str]:
    """Timed sections for this learner, preserving the shared room order.

    A snapshot limits either mode. Older live rows use the configured room.
    """
    if sitting.get("assigned_skills") is not None or is_retake(exam):
        assigned = set(sitting.get("assigned_skills") or [])
        sections = [s for s in _LRW_ORDER if s in assigned]
    else:
        sections = _configured_sections(exam)
    if sitting.get("writing_not_applicable_at"):
        # MOCKLRONLY-0104: an admin recorded that THIS sitting took no Writing.
        # Only this sitting changes; the exam and its siblings keep Writing.
        sections = [s for s in sections if s != "writing"]
    return sections


def _speaking_required(sitting: dict, exam: dict) -> bool:
    assigned = sitting.get("assigned_skills")
    if assigned is not None:
        return "speaking" in assigned
    return bool(exam.get("speaking_topic_set")) and not is_retake(exam)


def _require_assigned_skill(sitting: dict, skill: str) -> None:
    assigned = sitting.get("assigned_skills")
    if assigned is not None and skill not in assigned:
        raise SittingConflictError(f"Bạn không được gán phần {skill}.")
    if skill == "writing" and sitting.get("writing_not_applicable_at"):
        raise SittingConflictError("Lượt thi này không có phần Writing.")


def retake_time_remaining_seconds(sitting: dict, exam: dict, section: str) -> Optional[int]:
    """Seconds left in a RETAKE section's countdown — clocked PER SITTING (each
    student times independently). None until the student starts the section."""
    if section not in _LRW_ORDER:
        return None
    started = _parse_ts(sitting.get(f"{section}_started_at"))
    if not started:
        return None
    duration = _section_duration_seconds(exam, section)
    elapsed = (_now() - started).total_seconds()
    return max(0, int(duration - elapsed))


def retake_active_section(sitting: dict, exam: dict) -> tuple[str, Optional[int]]:
    """(active_section, time_left) for a retake sitting, computed per-student.
    A started-but-not-submitted section is the active one (its clock runs); if
    none is in progress the student is at the section MENU ('not_started'); once
    every assigned section is submitted → 'done'."""
    sections = _sitting_sections(sitting, exam)
    for s in sections:
        if sitting.get(f"{s}_started_at") and not sitting.get(_SUBMITTED_COL[s]):
            return s, retake_time_remaining_seconds(sitting, exam, s)
    if sections and all(sitting.get(_SUBMITTED_COL[s]) for s in sections):
        return "done", None
    return "not_started", None


def _get_assignment(exam_id: str, user_id: str) -> Optional[dict]:
    rows = supabase_admin.table("mock_exam_assignments").select("*").eq(
        "exam_id", str(exam_id),
    ).eq("user_id", str(user_id)).limit(1).execute().data or []
    return rows[0] if rows else None


def _assert_retake_window_open(assignment: dict) -> None:
    """The per-student availability window. Raises WindowClosedError outside it."""
    now = _now()
    of = _parse_ts(assignment.get("open_from"))
    ou = _parse_ts(assignment.get("open_until"))
    if of and now < of:
        raise WindowClosedError("Chưa đến giờ làm bài test lại.")
    if ou and now > ou:
        raise WindowClosedError("Đã quá giờ làm bài test lại.")


# ── Assigned exams: audiences and the self-paced chain ─────────────────
# EXAMMOCK-0071 FR-014 (G08-T22) on the MOCKORG-0086 plan 5.5 contract. Every
# helper below is a no-op while the runtime flag mock_exam_audiences_learner is
# off (the same helper the admin schedule() reads), so the
# cohort_id / mock_exam_assignments path stays exactly as it was.

_AUDIENCE_COLS = "exam_id, user_id, skills, selected, open_from, open_until, purpose, added_at"


def audiences_learner_enabled() -> bool:
    """The runtime flag ``mock_exam_audiences_learner`` (the same key and
    cache the admin ``schedule`` reads through ``learner_gate_enabled``).

    True or False only when the flag was read. When it cannot be read the
    state is unknown, and the old gate does not enforce FR-014 (only selected
    learners on the list may enter), so this raises AudienceUnavailableError:
    the learner routes answer 503 and no sitting is created (HOLD on #2581).
    Imported here: mock_exam_audience_service imports this module."""
    from services import runtime_flags
    from services.mock_exam_audience_service import LEARNER_GATE_FLAG
    try:
        return runtime_flags.is_enabled_strict(LEARNER_GATE_FLAG, default=False)
    except runtime_flags.FlagLookupError as exc:
        raise AudienceUnavailableError(_AUDIENCE_UNAVAILABLE_MESSAGE) from exc


def _self_paced_gap_seconds() -> int:
    try:
        return max(0, int(getattr(settings, "MOCK_SELF_PACED_GAP_SECONDS", 0) or 0))
    except (TypeError, ValueError):
        return 0


def _exams_with_audience(exam_ids) -> set:
    """Exam ids (of ``exam_ids``) that have at least one audience row. Such an
    exam is gated by the audience list only; one without rows keeps the old
    cohort/assignment gate (exams created before MOCKORG-0086)."""
    ids = [str(e) for e in exam_ids if e]
    out: set = set()
    for i in range(0, len(ids), _ID_CHUNK):
        chunk = ids[i:i + _ID_CHUNK]
        rows = _audience_read(lambda c=chunk: _paged(
            lambda: supabase_admin.table("mock_exam_audiences")
            .select("exam_id").in_("exam_id", c).order("exam_id")))
        out.update(str(r["exam_id"]) for r in rows)
    return out


def _pick_audience(rows: list) -> Optional[dict]:
    """The learner's selected row: ``main`` first, then ``makeup``."""
    chosen = [r for r in rows if r.get("selected")]
    chosen.sort(key=lambda r: 0 if (r.get("purpose") or "main") == "main" else 1)
    return chosen[0] if chosen else None


def _audience_rows_for_user(user_id: str) -> dict:
    """{exam_id: [rows]} of this learner's audience rows."""
    rows = _audience_read(lambda: _paged(
        lambda: supabase_admin.table("mock_exam_audiences").select(_AUDIENCE_COLS)
        .eq("user_id", str(user_id)).order("exam_id")))
    out: dict = {}
    for r in rows:
        out.setdefault(str(r["exam_id"]), []).append(r)
    return out


def _audience_row(exam_id, user_id) -> Optional[dict]:
    rows = _audience_read(lambda: supabase_admin.table("mock_exam_audiences").select(_AUDIENCE_COLS).eq(
        "exam_id", str(exam_id),
    ).eq("user_id", str(user_id)).execute().data or [])
    return _pick_audience(rows)


def _audience_gate(exam: dict, user_id: str) -> Optional[dict]:
    """Flag on and the exam has audience rows: the learner's selected row, or
    NotFoundError worded like an unknown code (FR-014: not on the list → 404 as
    if the exam did not exist). None means "use the old gate"."""
    if not audiences_learner_enabled() or not exam.get("id"):
        return None
    if str(exam["id"]) not in _exams_with_audience([exam["id"]]):
        return None
    row = _audience_row(exam["id"], user_id)
    if not row:
        raise NotFoundError(
            f"Không tìm thấy kỳ thi đã publish với mã {clip_user_value(exam.get('code') or '')!r}."
        )
    return row


def _audience_window_open(row: dict) -> bool:
    now = _now()
    of, ou = _parse_ts(row.get("open_from")), _parse_ts(row.get("open_until"))
    return not ((of and now < of) or (ou and now > ou))


def _audience_added_index(exam_ids) -> dict:
    """{(exam_id, user_id): earliest added_at} for every audience row of
    ``exam_ids``: one paged read per chunk, for a whole reaper sweep (CR #2581
    item 4) instead of one read per sitting."""
    ids = [str(e) for e in exam_ids if e]
    out: dict = {}
    for i in range(0, len(ids), _ID_CHUNK):
        chunk = ids[i:i + _ID_CHUNK]
        rows = _audience_read(lambda c=chunk: _paged(
            lambda: supabase_admin.table("mock_exam_audiences")
            .select("exam_id, user_id, added_at").in_("exam_id", c).order("exam_id")))
        for r in rows:
            added = _parse_ts(r.get("added_at"))
            if added is None or not r.get("user_id"):
                continue
            key = (str(r["exam_id"]), str(r["user_id"]))
            if key not in out or added < out[key]:
                out[key] = added
    return out


def is_self_paced_chain(sitting: dict, exam: dict, added_index: Optional[dict] = None) -> bool:
    """True when this sitting runs its sections back to back (plan 5.5).

    Only with the flag on, on a self-paced exam that has an audience row for
    this learner, and only for a sitting created at or after that row was added
    (coordinator decision 23/11, option A). A retake sitting created through
    the old assignment path, before the row existed, keeps the section menu
    until it finishes, so a learner paused between sections is never timed or
    auto-submitted by the new rule.

    Known gap (option A): a sitting created while the flag was still off on an
    exam that already had its audience row switches to the chain when the flag
    turns on. Before turning the flag on, check that no such sitting is in
    progress (rollout check)."""
    # ``added_index`` given: the reaper already read the flag as on for this sweep.
    if not is_retake(exam) or (added_index is None and not audiences_learner_enabled()):
        return False
    if not sitting.get("assigned_skills") or not _sitting_sections(sitting, exam):
        return False
    created = _parse_ts(sitting.get("created_at"))
    if created is None:
        return False
    if added_index is not None:
        first = added_index.get((str(sitting.get("mock_exam_id")), str(sitting.get("user_id"))))
        return first is not None and created >= first
    rows = _audience_read(lambda: supabase_admin.table("mock_exam_audiences").select(_AUDIENCE_COLS).eq(
        "exam_id", str(sitting.get("mock_exam_id")),
    ).eq("user_id", str(sitting.get("user_id"))).execute().data or [])
    added = [t for t in (_parse_ts(r.get("added_at")) for r in rows) if t is not None]
    return bool(added) and created >= min(added)


def self_paced_timeline_for(sitting: dict, exam: dict, now: Optional[datetime] = None):
    """The shared plan 5.5 timeline for one sitting, with this exam's section
    durations (``mock_exam_modes.self_paced_timeline``; never a second formula)."""
    sections = _sitting_sections(sitting, exam)
    return mock_exam_modes.self_paced_timeline(
        sitting, exam, now or _now(),
        durations={s: _section_duration_seconds(exam, s) for s in sections},
        gap_seconds=_self_paced_gap_seconds(),
        open_until=sitting.get("retake_open_until"),
    )


def advance_self_paced(sitting: dict, exam: dict, now: Optional[datetime] = None):
    """Plan 5.5 point 2: the server stamps each next section's start at
    min(submit, deadline) of the one before (+ gap), the moment it is due.
    Compare-and-set on a null stamp and a live status, so a second caller (a
    poll, the reaper, another tab) never moves a start. Returns the refreshed
    sitting and its timeline."""
    timeline = self_paced_timeline_for(sitting, exam, now)
    if not timeline.due_start_stamps:
        return sitting, timeline
    starts = {w.section: w.starts_at for w in timeline.sections}
    for section in timeline.due_start_stamps:
        col = f"{section}_started_at"
        supabase_admin.table("mock_exam_sittings").update({
            col: starts[section].isoformat(),
        }).eq("id", str(sitting["id"])).in_(
            "status", ["registered", "lrw_in_progress"],
        ).is_(col, "null").execute()
    fresh = get_sitting(sitting["id"]) or sitting
    return fresh, self_paced_timeline_for(fresh, exam, now)


def self_paced_state(sitting: dict, exam: dict, timeline) -> dict:
    """Learner-facing per-section state of a chain sitting (FR-014)."""
    released = sitting.get("status") == "released"
    current = timeline.current_section
    now = _now()
    starts_in = 0
    sections = []
    for w in timeline.sections:
        if w.submitted_at is not None:
            status = "released" if released else "submitted"
        elif w.section == current:
            status = "in_progress"
            # Only with MOCK_SELF_PACED_GAP_SECONDS > 0: the current section
            # opens after the gap. Relative seconds, so the runner's countdown
            # does not depend on the device clock.
            starts_in = max(0, math.ceil((w.starts_at - now).total_seconds()))
        elif w.deadline <= now:
            status = "submitted"  # time ran out; the server collects it
        else:
            status = "not_started"
        sections.append({
            "section": w.section, "status": status,
            "started_at": w.starts_at.isoformat(),
            "ends_at": w.ends_at.isoformat(),
        })
    return {
        "state": timeline.state,
        "started_at": timeline.started_at.isoformat() if timeline.started_at else None,
        "expected_end_at": timeline.expected_end_at.isoformat() if timeline.expected_end_at else None,
        "current_section": current,
        "section_time_left_seconds": timeline.section_time_left_seconds,
        "starts_in_seconds": starts_in,
        "gap_seconds": _self_paced_gap_seconds(),
        "open_until": sitting.get("retake_open_until"),
        "total_seconds": sum(_section_duration_seconds(exam, s) for s in _sitting_sections(sitting, exam)),
        "sections": sections,
    }


# ── Lifecycle ─────────────────────────────────────────────────────────


def _read_live_exam_sitting(exam_id, user_id: str) -> Optional[dict]:
    """Return the learner's non-terminal sitting for one exam (not released/void).

    Unlike ``live_sitting_for_user``, this includes ``speaking_pending`` and
    propagates read errors (mục 908 · D-1180).
    """
    existing = supabase_admin.table("mock_exam_sittings").select("*").eq(
        "mock_exam_id", exam_id,
    ).eq("user_id", str(user_id)).not_.in_(
        "status", ["released", "void"],
    ).limit(1).execute()
    return existing.data[0] if existing.data else None


def _resume_existing_sitting(row: dict, exam: dict) -> dict:
    """Return an existing non-terminal sitting with ``created: False``.

    Retires abandoned sittings once the room has closed and reconciles
    speaking-only sittings still in ``registered``/``lrw_in_progress``.
    """
    if _retire_abandoned_sitting(row, exam):
        raise WindowClosedError(
            "Kỳ thi đã kết thúc — không còn phần nào để làm."
        )
    if row.get("assigned_skills") == ["speaking"] and row["status"] in ("registered", "lrw_in_progress"):
        row = _reconcile_terminal(row["id"], exam)
    return {**row, "created": False}


def _sections_over(exam: dict) -> set:
    """Sections the room has already turned in: everything before the active
    one, plus the active one during its pause. None of them is swept again."""
    active = exam.get("active_section") or "not_started"
    over = set(_LRW_ORDER[:_LRW_ORDER.index(active)]) if active in _LRW_ORDER else set()
    if active in _LRW_ORDER and exam.get("collected_section") == active:
        over.add(active)
    return over


def create_sitting(user_id: str, code: str) -> dict:
    """Open (or resume) a sitting for `user_id` on the exam identified by `code`.

    Gates: exam must be published, inside its window, and — if the exam is
    cohort-restricted — the user must be a member. Idempotent: an existing
    non-terminal sitting (status not in released/void) is returned as-is, so a
    reload or double-click doesn't create a second sitting. The
    uq_mock_sitting_active partial index (mig 146) is the DB backstop.
    """
    exam = get_published_exam(code)
    if not exam:
        raise NotFoundError(
            f"Không tìm thấy kỳ thi đã publish với mã {clip_user_value(code)!r}."
        )

    # RESUME FIRST: return an existing non-terminal sitting before applying the
    # entry gates. A mid-exam student who refreshes after the admin CLOSED the
    # live gate (to block late entrants) must not be locked out of their own
    # in-progress sitting.
    existing_row = _read_live_exam_sitting(exam["id"], user_id)
    if existing_row:
        # SAY SO. The runner counts a "resume" as an integrity signal, and it
        # was inferring newness from mutable sitting fields: a reload before the
        # first section is collected looks exactly like a fresh 'registered' row
        # with nothing submitted, while a genuinely new arrival during a section
        # PAUSE is born with a submitted stamp and looked like a resume
        # (Codex review, PR #849). Only this function knows which happened.
        return _resume_existing_sitting(existing_row, exam)

    # FR-016 maintenance: only a NEW sitting is refused. The resume branch above
    # already returned, so a mid-exam learner is never locked out.
    from services.maintenance_guard import block_new_work
    block_new_work()

    # FR-014 (flag on, exam with audience rows): the list decides who may sit;
    # someone not on it gets the unknown-code 404. One sitting per learner:
    # a retake is a make-up exam issued by the admin (plan 5.5 point 7).
    audience = _audience_gate(exam, user_id)
    if audience is not None:
        taken = supabase_admin.table("mock_exam_sittings").select("id").eq(
            "mock_exam_id", exam["id"],
        ).eq("user_id", str(user_id)).eq("status", "released").limit(1).execute()
        if taken.data:
            raise SittingConflictError(
                "Bạn đã làm kỳ thi này. Muốn làm lại, hãy nhờ giáo viên mở kỳ thi bù."
            )

    if not is_retake(exam) and (audience is None or "listening" in audience["skills"]):
        _guard_listening_scoring(exam.get("listening_test_id"), SittingConflictError)

    # NEW sitting only: apply the entry gates.
    #
    # C3 — one live sitting per student, across ALL exams. A student in two
    # cohorts could see (and open) two exams at once; the pre-existing unique
    # index is per (exam, user) and never stopped that. Checked AFTER the resume
    # branch above, so this can never block someone from their own exam in
    # progress — only from starting a second one on top of it.
    other = live_sitting_for_user(user_id, exclude_exam_id=exam["id"])
    if other:
        # ...unless the seat is being held by a row that can never progress. A
        # student rostered onto an exam they never opened keeps a `registered`
        # sitting after that exam finishes, and nothing collects it — so the
        # message below would tell them to go and finish an exam that ended
        # weeks ago. Retire it here rather than making them wait for the next
        # janitor tick; strictly guarded, so a real paper is never touched.
        blocker = get_sitting(other["id"]) or {}
        blocking_exam = get_published_exam_by_id(str(other["mock_exam_id"])) or {}
        if not _retire_abandoned_sitting(blocker, blocking_exam):
            raise SittingConflictError(
                "Bạn đang có một bài thi chưa hoàn thành. Hãy hoàn thành bài đó "
                "trước khi bắt đầu kỳ thi khác."
            )

    new_row = {
        "mock_exam_id": exam["id"],
        "user_id":      str(user_id),
        "status":       "registered",
        "sealed":       True,
    }
    if audience is not None:
        new_row["assigned_skills"] = audience["skills"]
        if set(audience["skills"]) == {"speaking"}:
            new_row["status"] = "speaking_pending"
    if is_retake(exam):
        # Retake: access via a per-student assignment within its window (NOT
        # cohort / NOT the shared is_open gate). Snapshot the assigned skills +
        # window onto the sitting so the runner/reconcile are skill-scoped and
        # each student times independently.
        # FR-014: with an audience row, that row is the assignment (skills and
        # the learner's own window).
        assignment = audience if audience is not None else _get_assignment(exam["id"], user_id)
        if not assignment:
            raise NotEligibleError("Bạn chưa được gán làm bài test lại này.")
        _assert_retake_window_open(assignment)
        new_row["assigned_skills"]   = assignment.get("skills") or []
        if "listening" in new_row["assigned_skills"]:
            _guard_listening_scoring(exam.get("listening_test_id"), SittingConflictError)
        new_row["retake_open_from"]  = assignment.get("open_from")
        new_row["retake_open_until"] = assignment.get("open_until")
    else:
        # Sequential: live-open toggle (primary proctor gate) + optional window
        # + cohort membership.
        if not exam.get("is_open"):
            raise WindowClosedError("Kỳ thi chưa mở. Vui lòng chờ giám khảo mở kỳ.")
        if (exam.get("active_section") or "not_started") == "done":
            # AN EXAM THAT HAS ENDED CANNOT SEAT ANYONE. `is_open` is a manual
            # toggle the invigilator can simply forget after the final advance,
            # and it was the only gate here — so a student arriving late got a
            # `registered` sitting on an exam with no section left to open. That
            # row is a dead end that then holds their ONE live seat (mig 162)
            # and locks them out of every future exam until the janitor runs
            # (Codex adversarial review, 2026-07-26).
            raise WindowClosedError(
                "Kỳ thi đã kết thúc — không còn phần nào để làm."
            )
        _assert_window_open(exam)
        # FR-014: an audience exam seats its list (checked above), not cohort_id.
        if audience is None and exam.get("cohort_id") and not _user_in_cohort(user_id, exam["cohort_id"]):
            if _user_in_archived_cohort(user_id, exam["cohort_id"]):
                raise NotEligibleError(MOCK_CLASS_ENDED_MESSAGE)
            raise NotEligibleError("Bạn không thuộc lớp được mở kỳ thi này.")
        # ARRIVING DURING THE PAUSE. Papers for the active section are already
        # in; the invigilator has not opened the next one. Being born with that
        # section stamped submitted is what keeps this student in the waiting
        # room — otherwise their fresh row has no stamp, the runner's
        # isOpenSection test passes, and they are handed the collected paper
        # with the class clock running (Codex review, PR #843).
        #
        # ARRIVING AFTER A SECTION IS OVER. Sections run in a fixed order, so
        # every one before the active section is already collected and will never
        # be swept again. Left unstamped, the sitting can never be fully in: no
        # review row, and it holds the student's one live seat forever.
        over = _sections_over(exam)
        sections = _sitting_sections(new_row, exam)
        if sections and over.issuperset(sections) and not _speaking_required(new_row, exam):
            # The last section is in and nothing is left to do: seating someone
            # here only adds an empty paper for the reviewer.
            raise WindowClosedError(
                "Kỳ thi đã kết thúc — không còn phần nào để làm."
            )
        for section in sections:
            if section in over:
                new_row[_SUBMITTED_COL[section]] = _now_iso()

    try:
        inserted = supabase_admin.table("mock_exam_sittings").insert(new_row).execute()
    except Exception as exc:  # noqa: BLE001
        # Both partial unique indexes backstop concurrent opens (mục 908):
        # - uq_mock_sitting_active (mig 146): same (exam, user)
        # - uq_mock_sitting_one_live_per_user (mig 162): another live exam
        err_text = str(exc)
        is_same_exam_race = "uq_mock_sitting_active" in err_text
        is_other_exam_race = "uq_mock_sitting_one_live_per_user" in err_text
        if is_same_exam_race or is_other_exam_race:
            try:
                raced = _read_live_exam_sitting(exam["id"], user_id)
            except Exception as read_exc:  # noqa: BLE001
                logger.warning(
                    "[mock-exams] race re-read failed exam=%s: %s",
                    exam.get("id"), read_exc.__class__.__name__,
                )
                raise SittingLookupUnavailableError(
                    "Chưa kiểm tra được lượt thi hiện tại. Vui lòng thử lại sau ít phút."
                ) from read_exc
            if raced:
                return _resume_existing_sitting(raced, exam)
            if is_same_exam_race:
                raise SittingConflictError(
                    "Trạng thái lượt thi vừa thay đổi, vui lòng tải lại trang."
                ) from exc
            raise SittingConflictError(
                "Bạn đang có một bài thi chưa hoàn thành. Hãy hoàn thành bài đó "
                "trước khi bắt đầu kỳ thi khác."
            ) from exc
        raise
    if not inserted.data:
        raise MockExamError(f"Không tạo được sitting cho exam={code}.")
    row = inserted.data[0]

    # RE-READ THE PAUSE MARKER AFTER THE INSERT. The check above ran against an
    # exam row read BEFORE the insert, while /collect sets `collected_section`
    # and sweeps the sittings as separate queries. A student who started opening
    # the exam before the marker was set but whose row landed after the sweep is
    # therefore neither swept NOR born submitted — and the runner hands them the
    # section the room already turned in (Codex review, PR #843).
    #
    # There is no cross-table transaction through PostgREST, so this closes the
    # window from the other end: whatever the marker says NOW is what the
    # freshly-inserted row is made to agree with.
    if not is_retake(exam):
        fresh = get_published_exam_by_id(exam["id"]) or {}
        if (fresh.get("active_section") or "not_started") == "done":
            if _retire_abandoned_sitting(row, fresh):
                raise WindowClosedError(
                    "Kỳ thi đã kết thúc — không còn phần nào để làm."
                )
            refreshed = get_sitting(row["id"]) or row
            if refreshed.get("status") == "void" or _is_late_open_at_done(refreshed, fresh):
                raise WindowClosedError(
                    "Kỳ thi đã kết thúc — không còn phần nào để làm."
                )
            row = refreshed
        over_now = _sections_over(fresh)
        for section in _sitting_sections(row, fresh):
            if section not in over_now or row.get(_SUBMITTED_COL[section]):
                continue
            stamped = supabase_admin.table("mock_exam_sittings").update({
                _SUBMITTED_COL[section]: _now_iso(),
            }).eq("id", row["id"]).is_(
                _SUBMITTED_COL[section], "null",
            ).execute()
            if stamped.data:
                logger.info(
                    "[mock-exam] sitting=%s born after %s was collected — stamped submitted",
                    row["id"], section,
                )
                row = stamped.data[0]

    logger.info(
        "[mock-exam] created sitting=%s user=%s exam=%s", row["id"], user_id, code,
    )
    return {**row, "created": True}


def attach_attempt(
    sitting_id: str, user_id: str, section: str, attempt_id: str,
) -> dict:
    """Bind a validated domain attempt to the sitting (both directions).

    Only reading/listening (writing is the native step; speaking uses
    record_speaking). Before binding, VALIDATE — an authenticated student owns
    this endpoint, so we cannot trust the supplied attempt id:
      - the attempt row must exist,
      - it must belong to the sitting's owner (no attaching someone else's work),
      - it must be an attempt of the exam's CONFIGURED test for this section
        (no attaching an unrelated / easier test), and
      - the section must not already be bound to a DIFFERENT attempt (no swap
        after a retake).
    Then write the id onto the sitting (→ review console) and sitting_id back
    onto the attempt (→ the seal hook the submit/review endpoints check).
    """
    binding = _SECTION_ATTEMPT.get(section)
    if not binding:
        raise SittingConflictError(
            f"Section không gắn được attempt: {clip_user_value(section)!r}"
        )
    link_col, domain_table, exam_test_col = binding

    sitting = get_sitting(sitting_id)
    if not sitting:
        raise NotFoundError(f"Sitting {sitting_id} không tồn tại.")
    _assert_owner(sitting, user_id)
    _require_assigned_skill(sitting, section)
    if str(sitting.get(link_col) or "") == str(attempt_id):
        canonical = supabase_admin.table(domain_table).select(
            "id,user_id,test_id,sitting_id,attempt_purpose,status",
        ).eq("id", str(attempt_id)).limit(1).execute().data or []
        if canonical and canonical[0].get("attempt_purpose") == "mock_delivery":
            row = canonical[0]
            if str(row.get("user_id")) != str(user_id) or str(row.get("sitting_id")) != str(sitting_id):
                raise SittingConflictError("Canonical attempt binding không hợp lệ.")
            return sitting
    if sitting["status"] in ("released", "void"):
        raise SittingConflictError(f"Sitting đang ở trạng thái {sitting['status']!r}.")

    exam = get_published_exam_by_id(sitting["mock_exam_id"]) or {}
    if is_retake(exam):
        # Retake has no shared advance gate: the section must be assigned to this
        # student and already STARTED (its per-sitting clock running).
        if section not in _sitting_sections(sitting, exam):
            raise SittingConflictError(f"Bạn không được gán phần {section}.")
        if not sitting.get(f"{section}_started_at"):
            raise SittingConflictError(f"Phần {section} chưa bắt đầu.")
    # Sequential gate: a domain attempt can only be attached while the ADMIN has
    # this section open. Defense in depth — the runner UI only shows a section
    # once it's active, but the endpoint itself must not trust that.
    elif (exam.get("active_section") or "not_started") != section:
        raise SittingConflictError(
            f"Phần {section} chưa được giám thị mở — không thể nộp bài."
        )
    elif exam.get("collected_section") == section:
        # THE PAUSE DELIBERATELY LEAVES active_section ALONE, so the gate above
        # cannot see it. Without this, an attempt whose creation finished after
        # the sweep still attaches: _collect_section_for_sitting() has already
        # stamped the sitting and skipped grading (no attempt was bound yet),
        # later sweeps skip the now-submitted sitting, and that attempt is never
        # graded — an incomplete full-test result nobody is told about
        # (Codex review, PR #843).
        raise SittingConflictError(
            f"Phần {section} đã được thu bài — không nhận thêm bài làm."
        )

    # Same fact from the SITTING's side: this student's paper is already in.
    # Belt and braces, because collect stamps the sittings one by one and the
    # exam-level marker is cleared the moment the admin advances.
    if sitting.get(_SUBMITTED_COL.get(section) or ""):
        raise SittingConflictError(
            f"Phần {section} của bạn đã được thu — không nhận thêm bài làm."
        )

    r = supabase_admin.table(domain_table).select(
        "id, user_id, test_id, status",
    ).eq("id", str(attempt_id)).limit(1).execute()
    if not r.data:
        raise NotFoundError(f"Attempt {attempt_id} không tồn tại.")
    att = r.data[0]
    if str(att.get("user_id")) != str(sitting["user_id"]):
        raise PermissionError("Bài làm không thuộc về thí sinh của kỳ thi này.")

    expected_test = exam.get(exam_test_col)
    if expected_test and str(att.get("test_id")) != str(expected_test):
        raise SittingConflictError("Bài làm không khớp đề của kỳ thi này.")

    existing = sitting.get(link_col)
    if existing and str(existing) != str(attempt_id):
        # Allow REPLACING an unsubmitted prior attempt (resume after a reload
        # abandoned the first attempt and the runner minted a new one). Only a
        # SUBMITTED prior attempt is locked — no swap-to-a-better one after
        # finishing.
        prev = supabase_admin.table(domain_table).select(
            "status, answers",
        ).eq("id", str(existing)).limit(1).execute()
        if prev.data and prev.data[0].get("status") == "submitted":
            raise SittingConflictError(
                f"Phần {section} đã nộp — không thể thay bài làm khác."
            )
        # Never trade WORK for a blank page. The runner is supposed to resume an
        # open attempt, but if that ever fails and it mints an empty one instead,
        # re-binding here would hand the examiner the empty one and the answers
        # the student actually gave would be orphaned on the abandoned row.
        # Losing the swap is recoverable; losing the answers is not.
        if _attempt_has_answers(domain_table, existing) \
                and not _attempt_has_answers(domain_table, attempt_id):
            raise SittingConflictError(
                f"Phần {section} đã có bài làm — không thể thay bằng bài trống."
            )
        # else: fall through and re-bind to the fresh (resumed) attempt.

    linked = supabase_admin.table("mock_exam_sittings").update({
        link_col: str(attempt_id),
    }).eq("id", str(sitting_id)).not_.in_("status", ["released", "void"]).execute()
    if not linked.data:
        raise SittingConflictError("Trạng thái lượt thi vừa thay đổi — tải lại trang.")
    supabase_admin.table(domain_table).update({
        "sitting_id": str(sitting_id),
    }).eq("id", str(attempt_id)).execute()
    logger.info(
        "[mock-exam] sitting=%s attach %s attempt=%s", sitting_id, section, attempt_id,
    )
    return get_sitting(sitting_id) or sitting


def _attempt_has_answers(domain_table: str, attempt_id) -> bool:
    """Does this domain attempt hold at least one non-empty answer?

    The two runners persist answers differently — Listening keeps a JSONB array
    on the attempt row, Reading keeps one row per question in
    reading_attempt_answers (mig 088) — so the check has to branch. Blank
    strings don't count: a row exists the moment a field is touched and cleared.

    Raises on a lookup failure rather than returning False. The caller uses this
    to decide whether a re-bind would ORPHAN existing work, so "I couldn't
    check" must not be answered with "there is nothing there" — that is the one
    wrong answer, and it fails in exactly the direction this guard exists to
    prevent (Codex review, PR #834).
    """
    if not attempt_id:
        return False
    try:
        if domain_table == "reading_test_attempts":
            rows = supabase_admin.table("reading_attempt_answers").select(
                "user_answer",
            ).eq("attempt_id", str(attempt_id)).execute().data or []
            return any(str(r.get("user_answer") or "").strip() for r in rows)
        rows = supabase_admin.table(domain_table).select("answers").eq(
            "id", str(attempt_id),
        ).limit(1).execute().data or []
        if not rows:
            return False
        return any(
            str(a.get("user_answer") or "").strip()
            for a in (rows[0].get("answers") or [])
        )
    except Exception as exc:  # noqa: BLE001
        logger.exception("[mock-exam] answer-presence check failed for %s", attempt_id)
        raise MockExamError(
            "Không kiểm tra được bài làm hiện có — tạm dừng để tránh mất bài."
        ) from exc


def _word_count(text: str) -> int:
    return writing_word_count(text)


def submit_writing(
    sitting_id: str, user_id: str, task1_text: str, task2_text: str,
    *, finalize: bool = False, base_saved_at: Any = _UNSET,
) -> dict:
    """Store the two essay texts on the sitting (P1 native writing capture).

    `finalize=False` (autosave) writes the draft only. `finalize=True` writes
    the payload AND stamps writing_submitted_at IN THE SAME STATEMENT — see
    below for why that has to be one write. Sealed by construction: the text
    lives on the sitting (admin-only); the student sees no band until release.
    """
    sitting = get_sitting(sitting_id)
    if not sitting:
        raise NotFoundError(f"Sitting {sitting_id} không tồn tại.")
    _assert_owner(sitting, user_id)
    _require_assigned_skill(sitting, "writing")
    # Only accept writing while the LRW block is live and Writing is the
    # currently-open section. Once finalised the text is final — a retry must
    # NOT overwrite the graded submission.
    #
    # `registered` counts as live here: when Writing is the first section the
    # student opens, no Listening/Reading attempt has moved the sitting on yet.
    if sitting["status"] not in _LIVE_STATUSES or sitting.get("writing_submitted_at"):
        raise SittingConflictError(
            "Không thể nộp/sửa Writing khi kỳ thi chưa mở hoặc đã nộp bài."
        )
    exam = get_published_exam_by_id(sitting["mock_exam_id"]) or {}
    if is_retake(exam):
        # Retake: Writing must be assigned + started (per-student), not gated on
        # a shared active_section.
        if "writing" not in _sitting_sections(sitting, exam):
            raise SittingConflictError("Bạn không được gán phần Writing.")
        if not sitting.get("writing_started_at"):
            raise SittingConflictError("Phần Writing chưa bắt đầu.")
    elif (exam.get("active_section") or "not_started") != "writing":
        raise SittingConflictError("Phần Writing chưa được giám thị mở.")
    elif exam.get("collected_section") == "writing" and not finalize:
        # THE PAUSE STOPS BACKGROUND AUTOSAVES, NOT THE STUDENT'S OWN SUBMIT.
        #
        # This guard used to reject both. But the FINAL submit is the request
        # carrying the newest text — everything typed since the last 15s
        # autosave — and the runner treats a 409 during the pause as "already
        # collected, we're done". So an admin pressing "Thu bài" while a student
        # was submitting silently dropped that text, and the sweep then promoted
        # the OLDER draft for grading: the guard meant to protect the paper was
        # the thing losing it (Codex adversarial review, 2026-07-26).
        #
        # Letting it through is safe because the write below is a
        # compare-and-set on writing_submitted_at being NULL. That stamp is
        # exactly what the sweep claims BEFORE _promote_writing_essays() reads
        # the payload, so a submit landing after the claim still cannot change
        # what was graded — and one landing before it saves work that would
        # otherwise be lost. The stamp, not the pause marker, is the real
        # boundary.
        raise SittingConflictError(
            "Phần Writing đã được thu bài — không nhận thêm bản nháp."
        )

    now = _now_iso()
    submission = {
        "task1": {"text": task1_text or "", "word_count": _word_count(task1_text),
                  "submitted_at": now},
        "task2": {"text": task2_text or "", "word_count": _word_count(task2_text),
                  "submitted_at": now},
    }
    # CONDITIONAL on the section still being open. The check above and this
    # write are not atomic, so an admin advance, the retake reaper, or another
    # tab could finalise Writing in between — and a late autosave would then
    # overwrite writing_submission AFTER _promote_writing_essays() had already
    # copied the older text, leaving the admin's word count disagreeing with the
    # essay actually graded (Codex review, PR #835).
    update: dict = {"writing_submission": submission}
    if sitting["status"] == "registered":
        update["status"] = "lrw_in_progress"
    if finalize:
        # ONE STATEMENT, not two. Stamping writing_submitted_at separately left
        # a window in which an autosave from another tab — or an older request
        # the client no longer tracks — passed the null-timestamp predicate and
        # replaced the final payload BEFORE _promote_writing_essays() read it.
        # The student would then submit one essay and have a stale draft graded
        # (Codex review, PR #835).
        update[_SUBMITTED_COL["writing"]] = now
    q = supabase_admin.table("mock_exam_sittings").update(update).eq(
        "id", str(sitting_id),
    ).in_("status", list(_LIVE_STATUSES)).is_("writing_submitted_at", "null").is_(
        "writing_not_applicable_at", "null",
    )
    if base_saved_at is not _UNSET:
        if base_saved_at is None:
            q = q.is_("writing_submission", "null")
        else:
            q = q.eq("writing_submission->task1->>submitted_at", str(base_saved_at))
    resp = q.execute()
    if not resp.data:
        if base_saved_at is not _UNSET:
            current = get_sitting(sitting_id)
            if (
                not current
                or current.get("status") not in _LIVE_STATUSES
                or current.get("writing_submitted_at")
                or current.get("writing_not_applicable_at")
            ):
                raise SittingConflictError(
                    "Phần Writing vừa được thu — bản nháp gửi sau không được ghi đè."
                )
            current_exam = get_published_exam_by_id(current["mock_exam_id"]) or {}
            if (
                not finalize
                and not is_retake(current_exam)
                and current_exam.get("collected_section") == "writing"
            ):
                raise SittingConflictError(
                    "Phần Writing đã được thu bài — không nhận thêm bản nháp."
                )
            saved = current.get("writing_submission")
            saved_at = (
                ((saved or {}).get("task1") or {}).get("submitted_at")
                if isinstance(saved, dict)
                else None
            )
            if (base_saved_at is None and saved is not None) or (
                base_saved_at is not None and saved_at != str(base_saved_at)
            ):
                raise WritingDraftMovedError(saved)
        raise SittingConflictError(
            "Phần Writing vừa được thu — bản nháp gửi sau không được ghi đè."
        )
    logger.info("[mock-exam] sitting=%s writing captured", sitting_id)
    return resp.data[0] if resp.data else {**sitting, "writing_submission": submission}


_WRITING_PROMOTE_GRACE_SECONDS = 5 * 60
_WRITING_PROMOTE_LOOKBACK_DAYS = 14
_WRITING_PROMOTE_MAX_PROMOTED = 50


def _adoptable_orphan_essay_id(
    sitting_id: str,
    task_type: str,
    expected_text: str,
    *,
    excluded_ids: set[str],
    older_than: Optional[datetime],
) -> Optional[str]:
    """Find an existing unlinked writing_essays row for (sitting_id, task_type)
    whose text matches the current submission so crash recovery re-links instead
    of creating a duplicate second row (Mục 856 Điều kiện 5). Any status counts:
    an unlinked essay is already in the mock queue, so an admin may have graded
    it, and a second row would lose that grading."""
    rows = (
        supabase_admin.table("writing_essays")
        .select("id, essay_text, created_at")
        .eq("sitting_id", str(sitting_id))
        .eq("task_type", task_type)
        .is_("deleted_at", "null")
        .execute()
    ).data or []
    wanted_text = (expected_text or "").strip()
    candidates: list[tuple[str, str]] = []
    for row in rows:
        eid = row.get("id")
        if not eid or str(eid) in excluded_ids:
            continue
        if (row.get("essay_text") or "").strip() != wanted_text:
            continue
        created_ts = _parse_ts(row.get("created_at"))
        if older_than is not None:
            if created_ts is None or created_ts > older_than:
                continue
        sort_key = created_ts.isoformat() if created_ts is not None else ""
        candidates.append((sort_key, str(eid)))
    if not candidates:
        return None
    candidates.sort(key=lambda item: item[0])
    return candidates[0][1]


def _promote_writing_essays(
    sitting_id: str,
    *,
    now: Optional[datetime] = None,
    adopt_any_age: bool = False,
) -> None:
    """Turn a submitted Writing section's raw JSON (writing_submission) into
    real writing_essays rows — the SAME rows grade.html/queue.html already
    manage — so the existing tier-pick → AI-grade → admin-review pipeline
    (built for regular Writing) works for mock essays too, instead of a
    separate bespoke display (2026-07-12).

    Rows are created with status='pending'. On the student-submit path the
    router then auto-starts AI grading (claim_mock_writing_grading), so a mock
    essay lands 'graded' and ready for admin review without a manual "Bắt đầu
    chấm" click; the server-side reaper/closed-tab path leaves them 'pending' for
    that button. The admin can also (re)grade via POST
    /admin/writing/essays/{id}/start-grading. Idempotent (skips a task whose
    essay id is already stamped, and adopts an unlinked orphan older than 5m
    before creating a new row) and never raises — a promotion failure must not
    block the section from being collected."""
    try:
        sitting = get_sitting(sitting_id)
        if not sitting:
            return
        if sitting.get("status") in ("void", "released"):
            return
        if sitting.get("writing_not_applicable_at"):
            return
        submission = sitting.get("writing_submission") or {}
        if not submission:
            return
        exam = get_published_exam_by_id(sitting["mock_exam_id"]) or {}
        student_res = supabase_admin.table("students").select("id").eq(
            "user_id", str(sitting["user_id"]),
        ).limit(1).execute()
        if not student_res.data:
            logger.warning(
                "[mock-exam] promote-writing sitting=%s: no students row for user=%s",
                sitting_id, sitting["user_id"],
            )
            return
        student_id = student_res.data[0]["id"]
        orphan_cutoff = (now or _now()) - timedelta(seconds=_WRITING_PROMOTE_GRACE_SECONDS)

        from services import essay_service
        updates: dict = {}
        for task_key, prompt_col, link_col in (
            ("task1", "writing_task1_prompt_id", "essay_task1_id"),
            ("task2", "writing_task2_prompt_id", "essay_task2_id"),
        ):
            if sitting.get(link_col):
                continue  # already promoted
            d = submission.get(task_key) or {}
            text = (d.get("text") or "").strip()
            if not text:
                continue
            prompt_id = exam.get(prompt_col)
            if not prompt_id:
                continue
            prompt_res = supabase_admin.table("writing_prompts").select(
                "task_type, prompt_text, title, prompt_image_url, "
                "prompt_image_analysis, prompt_image_analysis_reviewed",
            ).eq("id", str(prompt_id)).limit(1).execute()
            if not prompt_res.data:
                continue
            prompt = prompt_res.data[0]
            other_col = "essay_task2_id" if link_col == "essay_task1_id" else "essay_task1_id"
            excluded_ids = {
                str(v) for v in (sitting.get(other_col), updates.get(other_col)) if v
            }
            adopted_id = _adoptable_orphan_essay_id(
                sitting_id,
                prompt["task_type"],
                d["text"],
                excluded_ids=excluded_ids,
                older_than=None if adopt_any_age else orphan_cutoff,
            )
            if adopted_id is not None:
                essay_id = adopted_id
                created_new = False
            else:
                # only a REVIEWED extraction is trustworthy as a grading anchor —
                # mirrors routers/writing_student.py's submit-time snapshot so mock
                # Task 1 essays get the same verified answer key as regular ones
                # (they have no writing_assignments row, so the grading-time
                # fallback lookup can't find facts for them otherwise).
                prompt_image_analysis = (
                    prompt.get("prompt_image_analysis")
                    if prompt.get("prompt_image_analysis_reviewed") else None
                )
                row_info = essay_service.create_essay_row_only(
                    data={
                        "student_id":            student_id,
                        "task_type":             prompt["task_type"],
                        "prompt_text":           prompt["prompt_text"],
                        "prompt_image_url":      prompt.get("prompt_image_url"),
                        "prompt_image_analysis": prompt_image_analysis,
                        "essay_text":            d["text"],
                        "analysis_level":        3,
                        "status":                "pending",
                        # Stamp the reverse link so the grading queue can filter mock
                        # essays into their own tab (mig 148 column, mig 156 backfill).
                        "sitting_id":            str(sitting_id),
                    },
                    # Audit convention matches regular self-submit: the STUDENT's
                    # own user_id, not the reviewing admin.
                    admin_id=str(sitting["user_id"]),
                )
                essay_id = row_info["essay_id"]
                created_new = True
            linked = (
                supabase_admin.table("mock_exam_sittings")
                .update({link_col: essay_id})
                .eq("id", str(sitting_id))
                .is_(link_col, "null")
                .neq("status", "void")
                .execute()
            )
            if not linked.data:
                # Re-read before deleting (Mục 856 Điều kiện 5): if the sitting
                # actually points to this very essay (lost ACK), NEVER delete it.
                fresh = get_sitting(sitting_id) or {}
                if str(fresh.get(link_col) or "") == str(essay_id):
                    updates[link_col] = essay_id
                    continue
                if created_new:
                    supabase_admin.table("writing_essays").delete().eq(
                        "id", str(essay_id),
                    ).execute()
                continue
            updates[link_col] = essay_id

        if updates:
            logger.info(
                "[mock-exam] sitting=%s promoted writing essays: %s", sitting_id, updates,
            )
    except Exception:  # noqa: BLE001
        logger.exception("[mock-exam] promote-writing failed sitting=%s", sitting_id)


def backfill_promote_writing(exam_id: str) -> dict:
    """Create the missing writing_essays for a mock exam's sittings whose Writing
    was collected but never promoted — e.g. a cohort that sat the exam BEFORE the
    promotion feature shipped (PR #720, 2026-07-12), so their `writing_submission`
    text was captured but no essay rows were ever created and there is nothing to
    grade.

    Idempotent: `_promote_writing_essays` skips a task whose essay id is already
    stamped, so re-running is safe. Completeness is checked PER TASK — a sitting
    with only ONE task promoted (a partial earlier run) still has its other
    submitted task backfilled, instead of being treated as done. Per-sitting
    outcome:
      - already   : every submitted-with-text task already has an essay
      - promoted  : a missing task's essay was created now
      - no_writing: neither task has non-empty text
      - failed    : a task with text still has no essay after promotion (e.g. no
                    students row for the user, or the prompt is missing)
    Does NOT grade — grading is the separate bulk-grade step (and costs Gemini)."""
    sittings = (supabase_admin.table("mock_exam_sittings")
                .select("id, essay_task1_id, essay_task2_id, writing_submission")
                .eq("mock_exam_id", str(exam_id)).neq("status", "void")
                .execute()).data or []
    out: dict = {"total": len(sittings), "already": [], "promoted": [],
                 "no_writing": [], "failed": []}

    def _has_text(sub, task):
        return bool(((sub.get(task) or {}).get("text") or "").strip())

    for s in sittings:
        sid = s["id"]
        sub = s.get("writing_submission") or {}
        text = {"task1": _has_text(sub, "task1"), "task2": _has_text(sub, "task2")}
        if not (text["task1"] or text["task2"]):
            out["no_writing"].append(sid)
            continue
        # A task needs promotion if it has text but no essay id yet (per-task).
        essay = {"task1": bool(s.get("essay_task1_id")), "task2": bool(s.get("essay_task2_id"))}
        needs = [t for t in ("task1", "task2") if text[t] and not essay[t]]
        if not needs:
            out["already"].append(sid)
            continue
        _promote_writing_essays(str(sid))          # idempotent, never raises
        after = get_sitting(sid) or {}
        essay_after = {"task1": bool(after.get("essay_task1_id")),
                       "task2": bool(after.get("essay_task2_id"))}
        still_missing = [t for t in needs if not essay_after[t]]
        (out["failed"] if still_missing else out["promoted"]).append(sid)

    logger.info("[mock-exam] backfill promote exam=%s → %s", exam_id,
                {k: len(v) if isinstance(v, list) else v for k, v in out.items()})
    return out


# Auto-grade config for promoted mock Writing essays. 'standard' = AI grade only
# (the human review happens in the mock-review console, never the instructor
# queue — so mock essays deliberately don't create an instructor_reviews row);
# level 3 mirrors what _promote_writing_essays gives create_essay_row_only.
_MOCK_WRITING_GRADING_TIER = "standard"
_MOCK_WRITING_ANALYSIS_LEVEL = 3

# IELTS word minimums. Below these a task's essay is "too short" and is NOT
# auto-graded — it's held 'pending' for the admin to decide in the Mock queue tab
# whether to grade it anyway or skip it. task_type 'task1_*' → task1 threshold.
_WRITING_MIN_WORDS = {"task1": 150, "task2": 250}


def _sitting_lr_skills(sitting: dict) -> set:
    """Which of Listening/Reading this sitting actually runs.

    Mirrors mock_review_workflow._required_skills' two branches without importing
    it (that module imports this one — the dependency only goes one way):
      · assigned_skills set  → a retake, banded on THAT student's subset
      · otherwise            → the exam's configured sections
    """
    assigned = sitting.get("assigned_skills") or []
    if assigned:
        return {s for s in ("listening", "reading") if s in assigned}
    exam = get_published_exam_by_id(sitting.get("mock_exam_id")) or {}
    configured = set(_configured_sections(exam))
    return {s for s in ("listening", "reading") if s in configured}


def sitting_skills(
    sitting: dict,
    final_bands: Optional[dict] = None,
    *,
    exam: Optional[dict] = None,
    exam_loaded: bool = False,
) -> Optional[list]:
    """The skills this sitting actually set the student, in TRF order.

    Not the examiner's band form (_required_skills_for): that always carries
    Writing for a sequential exam because the admin still opens a Writing step,
    even when the exam has no Writing prompt to answer. Here a skill counts only
    when there was something to take:
      · assigned_skills set  → a retake: exactly the student's assigned skills
      · otherwise            → Listening/Reading with a configured test, Writing
                               with at least one prompt, Speaking with a topic set
    plus any skill that carries a final band anyway (a live Speaking assessment).
    None when the exam row is missing — the caller must not guess."""
    fb = final_bands or {}
    assigned = sitting.get("assigned_skills") or []
    if assigned:
        ran = set(assigned)
    else:
        exam_row = exam if exam_loaded else get_published_exam_by_id(sitting.get("mock_exam_id"))
        if not exam_row:
            return None
        ran = set()
        if exam_row.get("listening_test_id"):
            ran.add("listening")
        if exam_row.get("reading_test_id"):
            ran.add("reading")
        if writing_tasks_set(exam_row):
            ran.add("writing")
        if exam_row.get("speaking_topic_set"):
            ran.add("speaking")
    if sitting.get("writing_not_applicable_at"):
        ran.discard("writing")   # MOCKLRONLY-0104: never set for this sitting
    return [s for s in _BAND_SKILLS if s in ran or fb.get(s) is not None]


def lr_skill_states(sitting: dict) -> list:
    """Why a Listening/Reading skill has no band — for the student's TRF.

    The TRF lists only the skills carrying a band, so a bandless one VANISHED
    from the grid with no explanation: the student saw Reading and Writing and
    was left to guess what happened to Listening. This says it.

    The states are kept apart because they are different truths, and production
    proves they diverge — every stuck sitting here DID submit, on time, with a
    timestamp and 40 questions. Telling those students "không nhận được bài làm"
    would be a lie about their own exam:

      scored       — band exists; nothing to explain
      no_attempt   — no attempt row at all → genuinely never received
      no_answers   — submitted, but not one question answered → blank paper
      self_check_only — reference-answer review, no auto-scored questions
      mixed_no_band — scored and reference-answer questions, no official band
      no_band      — a paper without exactly 40 auto-scored questions, or a
                     40-question paper sat in an exam that has one
      general_training_raw — Reading General Training (no Phase-1 band table yet;
                             surface raw score instead of "below table")
      below_table  — answered some, scored too low for the published table
                     (e.g. 3/40): a real attempt, just no band to give

    Reads the persisted band_estimate (module-aware — General Training Reading
    has no Phase-1 table) rather than recomputing, same as _unconvertible_skills.

    Only the skills this sitting actually RUNS are reported. A writing-only
    retake, or a Reading+Writing exam (_configured_sections supports both), has
    no Listening — emitting it anyway would render "Không nhận được bài làm" for
    a skill the student was never set, which is the same falsehood
    writing_task_states already guards against (Codex review, PR #780).
    """
    lr = _sitting_lr_skills(sitting)
    out = []
    for skill, col, table in (
        ("listening", "listening_attempt_id", "listening_test_attempts"),
        ("reading",   "reading_attempt_id",   "reading_test_attempts"),
    ):
        if skill not in lr:
            continue
        aid = sitting.get(col)
        if not aid:
            out.append({"skill": skill, "state": "no_attempt",
                        "score": None, "max": None, "answered": None})
            continue
        cols = (
            "test_id, score, band_estimate, grading_details"
            if skill == "reading"
            else "score, band_estimate, grading_details"
        )
        rows = supabase_admin.table(table).select(cols).eq("id", str(aid)).limit(1).execute().data
        if not rows:
            # The sitting points at an attempt that isn't there — broken data, not
            # a blank paper. "Never received" is the honest thing to say.
            out.append({"skill": skill, "state": "no_attempt",
                        "score": None, "max": None, "answered": None})
            continue
        r = rows[0]
        gd = r.get("grading_details") or []
        answered = sum(1 for q in gd if str(q.get("user_answer") or "").strip())
        mode = score_mode(gd) if skill == "listening" else "scored"
        module = None
        if skill == "reading" and mode == "scored" and r.get("band_estimate") is None and answered > 0:
            test_id = r.get("test_id")
            if test_id:
                t_rows = (
                    supabase_admin.table("reading_tests")
                    .select("module")
                    .eq("id", str(test_id))
                    .limit(1)
                    .execute()
                    .data
                )
                if t_rows and isinstance(t_rows[0], dict):
                    module = t_rows[0].get("module")
        if mode == "self_check_only":
            state = "self_check_only"
        elif mode == "mixed":
            state = "mixed_no_band"
        elif (skill == "listening" and gd and answered
              and not listening_has_band_table(len(gd), scored_question_count(gd))):
            state = "no_band"
        elif (skill == "reading" and gd and not reading_has_band_table(len(gd)) and answered
              and r.get("band_estimate") is None):
            state = "no_band"
        elif r.get("band_estimate") is not None:
            state = "scored"
        elif answered == 0:
            state = "no_answers"
        elif module == "general_training":
            state = "general_training_raw"
        elif exam_lr_short_paper(get_published_exam_by_id(sitting.get("mock_exam_id")), skill):
            state = "no_band"
        else:
            state = "below_table"
        out.append({
            "skill":    skill,
            "state":    state,
            "score":    None if mode == "self_check_only" else r.get("score"),
            "max":      scored_question_count(gd) if skill == "listening" else (len(gd) or None),
            "score_mode": mode,
            "self_check_count": self_check_count(gd) if skill == "listening" else 0,
            "answered": answered,
        })
    return out


def exam_writing_task_types(exam: Optional[dict]) -> dict:
    """{"task1"/"task2": prompt task type} for the slots this exam filled.

    A custom exam may put any type in either slot (two Task 1s, one Task 2 in
    the first slot…). A slot that cannot be read is left out: its readers fall
    back to the type the slot is named after."""
    ids = {slot: str(exam[col]) for slot, col in (
        ("task1", "writing_task1_prompt_id"), ("task2", "writing_task2_prompt_id"),
    ) if (exam or {}).get(col)}
    if not ids:
        return {}
    try:
        rows = supabase_admin.table("writing_prompts").select(
            "id, task_type",
        ).in_("id", list(ids.values())).execute().data or []
    except Exception:  # noqa: BLE001
        logger.warning("[mock-exam] writing task types lookup failed exam=%s",
                       exam.get("id"), exc_info=True)
        return {}
    by_id = {str(r["id"]): r["task_type"] for r in rows if r.get("task_type")}
    return {slot: by_id[pid] for slot, pid in ids.items() if pid in by_id}


def _writing_labels(kinds: dict) -> dict:
    """Student-facing name per slot: "Task 1"/"Task 2" by prompt type, with a
    letter when two tasks share a type ("Task 1A", "Task 1B")."""
    names = {"task1": "Task 1", "task2": "Task 2"}
    if len(kinds) == 2 and len(set(kinds.values())) == 1:
        return {slot: names[kinds[slot]] + letter
                for slot, letter in zip(sorted(kinds), "AB")}
    return {slot: names[kind] for slot, kind in kinds.items()}


def _writing_kinds(exam: Optional[dict]) -> dict[str, str]:
    raw = exam_writing_task_types(exam)
    return {
        slot: ("task1" if str(tt).startswith("task1") else "task2")
        for slot, tt in raw.items()
    }


def exam_writing_labels(exam: Optional[dict]) -> dict[str, str]:
    """Per-slot Writing labels for an exam, computed once via `_writing_labels`."""
    kinds = _writing_kinds(exam)
    return _writing_labels(kinds) if kinds else {}


def exam_writing_no_auto_band(exam: Optional[dict]) -> bool:
    """True when an exam sets only 1 Writing task or 2 tasks of the same type."""
    kinds = _writing_kinds(exam)
    if not kinds:
        return False
    return len(kinds) == 1 or (len(kinds) == 2 and len(set(kinds.values())) == 1)


def exam_reports_raw_scores(exam: Optional[dict], *, strict: bool = False) -> bool:
    """True when the exam has a Listening/Reading paper without a raw/40 band
    table (the grader's `has_band_table` rule). Both papers then report raw
    scores: the 40-question one must not be the only one converted.

    A paper with only self-check questions decides nothing. An unread exam or
    count means "not raw", so bands stay required; ``strict`` raises instead."""
    if exam and isinstance(exam.get("raw_scores"), bool):
        return exam["raw_scores"]  # settled once by the bulk sign-off
    kwargs = {"strict": True} if strict else {}
    if strict and not exam:
        raise LookupError("mock exam not found")
    raw = False
    for tid, count, has_band_table in (
        ((exam or {}).get("listening_test_id"), _listening_total_questions, listening_has_band_table),
        ((exam or {}).get("reading_test_id"), _reading_total_questions, reading_has_band_table),
    ):
        total = count(tid, **kwargs) if tid else None
        raw = raw or (total is not None and not has_band_table(total))
    return raw


def exam_lr_short_paper(exam: Optional[dict], skill: str) -> bool:
    """True when `skill` is a Listening/Reading paper of a raw-score exam.

    Fail-closed: False when the test_id is absent or the question count cannot
    be read, so the examiner is still required to enter a band."""
    return (skill in ("listening", "reading") and bool((exam or {}).get(f"{skill}_test_id"))
            and exam_reports_raw_scores(exam))


def drop_band_in_raw_exam(attempt: dict, skill: str, result: dict) -> None:
    """Blank `result["band_estimate"]` when the attempt's exam reports raw scores.

    Done before the attempt is saved, so every reader of the row (class roster,
    band draft, result sheet, progress) agrees. A practice attempt is untouched.
    A failed lookup keeps the band: submitting must not depend on it."""
    if not attempt.get("sitting_id") or result.get("band_estimate") is None:
        return
    try:
        sitting = supabase_admin.table("mock_exam_sittings").select("mock_exam_id").eq(
            "id", str(attempt["sitting_id"])).limit(1).execute().data
        exam = get_published_exam_by_id(sitting[0]["mock_exam_id"]) if sitting else None
        if exam_lr_short_paper(exam, skill):
            result["band_estimate"] = None
    except Exception:  # noqa: BLE001
        logger.warning("[mock-exam] raw-score lookup failed %s attempt=%s",
                       skill, attempt.get("id"), exc_info=True)


def writing_task_states(
    sitting: dict,
    delivered: set,
    tasks_set: Optional[list[str] | tuple[str, ...] | set[str]] = None,
    task_types: Optional[dict] = None,
) -> list:
    """Per-task Writing outcome for the student's TRF — one entry per task.

    `task_types` (exam_writing_task_types) gives each slot's real task type, so
    the word minimum and the label follow the prompt, not the slot.

    Pure: `delivered` is the set the caller already computed (essay_service.
    delivered_essay_ids) and the word counts come off the sitting's own
    writing_submission — the same blob the admin roster reads. An earlier cut
    re-queried both and bought nothing but a second round-trip and a function
    that couldn't be tested without a database.

    The TRF used to surface a feedback link only for a DELIVERED essay and say
    nothing at all about a task that never got graded, so a student whose Task 2
    was too short just saw one link and no explanation of the gap. This reports
    what actually happened to each task so the page can say it out loud.

    States, straight off the row (never inferred from the band):
      delivered  — graded + reviewed + released → feedback is readable
      too_short  — below the IELTS minimum, so it was never auto-graded
      not_graded — has an essay, but no feedback the student can open
      missing    — the student wrote nothing for this task

    `too_short` is reported from word_count vs the minimum, NOT from the admin's
    retest decision: the word count is a fact on the row, while a retest flag is
    a judgement the admin may simply not have recorded. The page must be able to
    explain the gap either way.
    """
    # A retake may be assigned Listening/Reading only — assigned_skills is set
    # ONLY when the sitting is created from a retake assignment, so a non-empty
    # list without 'writing' means this student was never set Writing. The TRF
    # renders every non-delivered task as a gap, so returning tasks here would
    # tell them they failed to submit work that was never asked for (Codex
    # review, PR #777). Read off the sitting — mirrors _required_skills' retake
    # branch without paying its two queries.
    assigned = sitting.get("assigned_skills") or []
    if assigned and "writing" not in assigned:
        return []
    if sitting.get("writing_not_applicable_at"):
        # MOCKLRONLY-0104: Writing was never set for this sitting — no gap cards.
        return []

    ws = sitting.get("writing_submission") or {}
    ids = {"task1": sitting.get("essay_task1_id"), "task2": sitting.get("essay_task2_id")}
    allowed = set(tasks_set) if tasks_set else None
    # 'task1' / 'task2' by prompt type; a slot of unknown type keeps its own.
    kinds = {
        slot: "task1" if str((task_types or {}).get(slot) or slot).startswith("task1") else "task2"
        for slot in ("task1", "task2")
    }

    out = []
    for task in ("task1", "task2"):
        eid = ids[task]
        is_delivered = bool(eid and str(eid) in delivered)
        blob = ws.get(task) or {}
        raw_text = blob.get("text")
        has_text = isinstance(raw_text, str) and bool(raw_text.strip())
        wc = (
            _word_count(raw_text)
            if (not is_delivered and has_text)
            else blob.get("word_count")
        )
        minimum = _WRITING_MIN_WORDS[kinds[task]]
        # Did the student actually write anything? The essay id is NOT the test:
        # _promote_writing_essays is best-effort and returns without stamping one
        # (e.g. no students row), so text can sit on the sitting with no essay.
        # Calling that "missing" would tell the student they never submitted work
        # the row itself has captured (Codex review, PR #777).
        wrote = has_text or bool(wc)

        # Mục 1214 (D-1580): skip a task that the exam never set — UNLESS an
        # essay is attached or the student actually wrote something (including
        # purged text where only word_count remains).
        if allowed is not None and task not in allowed and not eid and not wrote:
            continue

        if is_delivered:
            state = "delivered"
        elif not wrote:
            state = "missing"
        elif wc is not None and wc < minimum:
            state = "too_short"
        else:
            state = "not_graded"

        out.append({
            "task":       task,
            "state":      state,
            "word_count": wc,
            "min_words":  minimum,
            # only a readable essay gets an id — an unreadable one would be a
            # dead-end link (writing-result.html gates on 'delivered').
            "essay_id":   str(eid) if is_delivered else None,
        })
    labels = _writing_labels({row["task"]: kinds[row["task"]] for row in out})
    for row in out:
        row["label"] = labels[row["task"]]
    return out


def writing_meets_min_words(essay: dict) -> bool:
    """True if the essay is long enough to auto-grade (Task 1 ≥150, Task 2 ≥250
    words). Recounts essay_text under the canonical IELTS rule when present so
    pre-existing pending rows cannot qualify via a stale punctuation-inflated
    word_count; falls back to word_count when essay_text is absent."""
    tt = str(essay.get("task_type") or "")
    key = "task1" if tt.startswith("task1") else "task2"
    essay_text = essay.get("essay_text")
    wc = _word_count(essay_text) if isinstance(essay_text, str) else int(essay.get("word_count") or 0)
    return wc >= _WRITING_MIN_WORDS[key]


def claim_mock_writing_grading(
    essay_ids: list, *, grading_tier: str = _MOCK_WRITING_GRADING_TIER,
    analysis_level: int = _MOCK_WRITING_ANALYSIS_LEVEL,
    selected_model: str | None = None,
) -> dict:
    """Word-count-gated claim of promoted mock Writing essays for AI grading.

    For each still-'pending' essay that MEETS the word minimum, atomically claim
    it (pending→grading + a job row). Returns
      {"queued": [(essay_id, job_id)], "short": [essay_id], "skipped": [essay_id],
       "failed": [essay_id]}
    — `queued` pairs the CALLER must launch as request-scoped BackgroundTasks (a
    service can't own request lifecycle); `short` = below the word minimum, left
    'pending' for the admin to decide in the Mock queue tab; `skipped` = not
    'pending' (already grading/graded) or lost the claim race; `failed` = the
    read or the claim errored, so the essay was NOT queued.

    `analysis_level` / `selected_model` configure the grading JOB (the word gate
    itself is fixed at the IELTS minimums). The auto-grade path uses the mock
    defaults; bulk-grade passes the admin's chosen depth/model through. A None
    model resolves to the level-aware default.

    Idempotent + best-effort: a falsy id is ignored; a read/claim error is
    logged, never raised — auto-grading must not fail the student's submit."""
    from services import essay_service  # local import avoids import-order coupling
    ids = [str(e) for e in essay_ids if e]
    result: dict = {"queued": [], "short": [], "skipped": [], "failed": []}
    if not ids:
        return result
    try:
        rows = supabase_admin.table("writing_essays").select(
            "id, task_type, essay_text, word_count, status",
        ).in_("id", ids).execute().data or []
    except Exception:  # noqa: BLE001
        logger.exception("[mock-exam] auto-grade: essay lookup failed ids=%s", ids)
        result["failed"] = ids
        return result
    by_id = {r["id"]: r for r in rows}
    for eid in ids:
        essay = by_id.get(eid)
        if not essay:
            continue
        if essay.get("status") != "pending":
            result["skipped"].append(eid)          # already grading/graded/etc.
            continue
        if not writing_meets_min_words(essay):
            result["short"].append(eid)            # held for admin decision
            continue
        try:
            job = essay_service.claim_pending_for_grading(
                eid,
                grading_tier=grading_tier,
                analysis_level=analysis_level,
                selected_model=selected_model or essay_service.default_grading_model(analysis_level),
            )
        except Exception:  # noqa: BLE001
            logger.exception("[mock-exam] auto-grade claim failed essay=%s", eid)
            result["failed"].append(eid)
            continue
        if job:
            result["queued"].append((eid, job["job_id"]))
        else:
            result["skipped"].append(eid)          # lost the pending→grading race
    return result


def skip_mock_writing_grading(essay_id: str, *, admin_id: str) -> dict:
    """Admin decides NOT to grade a too-short mock Writing essay — stamp
    grading_skipped_at (mig 156) so the mock release gate stops blocking on it.

    Narrowly scoped, because grading_skipped_at makes the release gate treat the
    essay as resolved: it may ONLY be set on a mock essay (sitting_id), that is
    still 'pending' (not in-flight/graded/reviewed/delivered), AND is genuinely
    too short (below the Task 1/Task 2 word minimum). This prevents a stray API
    call from publishing a gradeable or in-flight Writing task with no feedback."""
    try:
        rows = (supabase_admin.table("writing_essays")
                .select("id, sitting_id, status, task_type, essay_text, word_count")
                .eq("id", str(essay_id)).limit(1).execute()).data
    except Exception as exc:  # noqa: BLE001
        raise MockExamError(f"Lỗi truy vấn bài viết: {exc}")
    if not rows:
        raise NotFoundError("Không tìm thấy bài viết.")
    essay = rows[0]
    if not essay.get("sitting_id"):
        raise SittingConflictError("Chỉ áp dụng cho bài Writing của mock test.")
    if essay.get("status") != "pending":
        raise SittingConflictError(
            "Chỉ bỏ qua được bài chưa chấm (pending) — bài đang chấm/đã chấm hãy dùng luồng thường.")
    if writing_meets_min_words(essay):
        raise SittingConflictError("Bài đủ số từ — hãy chấm thay vì bỏ qua.")
    try:
        response = supabase_admin.table("writing_essays").update({
            "grading_skipped_at": _now_iso(),
            "grading_skipped_by": str(admin_id),
        }).eq("id", str(essay_id)).eq("status", "pending").is_(
            "grading_skipped_at", "null",
        ).execute()
    except Exception as exc:  # noqa: BLE001
        raise MockExamError(f"Lỗi cập nhật bài viết: {exc}")
    if not response.data:
        raise SittingConflictError(
            "Bài viết vừa được chấm hoặc bỏ qua bởi thao tác khác — tải lại trang."
        )
    return {"ok": True, "essay_id": str(essay_id), "grading_skipped": True}


def start_section(sitting_id: str, user_id: str, section: str) -> dict:
    """Retake only: the student begins a section → stamp its PER-SITTING clock.
    (Sequential opens sections via the admin's advance_section instead.)

    Validates: retake exam, the section is assigned to this student, the window
    is still open, the section isn't already submitted, and NO OTHER assigned
    section is currently in progress (one clock at a time). Idempotent — if THIS
    section's clock is already running, returns the sitting unchanged (a refresh
    mid-section must NOT restart the timer)."""
    if section not in _LRW_ORDER:
        raise SittingConflictError(f"Section không hợp lệ: {clip_user_value(section)!r}")
    sitting = get_sitting(sitting_id)
    if not sitting:
        raise NotFoundError(f"Sitting {sitting_id} không tồn tại.")
    _assert_owner(sitting, user_id)
    if sitting["status"] in ("released", "void"):
        raise SittingConflictError(f"Sitting đang ở trạng thái {sitting['status']!r}.")

    exam = get_published_exam_by_id(sitting["mock_exam_id"]) or {}
    if not is_retake(exam):
        raise SittingConflictError("Chỉ đề test lại mới tự bắt đầu từng phần.")
    if section not in _sitting_sections(sitting, exam):
        raise SittingConflictError(f"Bạn không được gán phần {section}.")
    # DO NOT START A CLOCK ON A SECTION THAT CANNOT BE RENDERED. assign() now
    # refuses to hand out a skill this exam has no paper for, but assignments
    # made before that check exist, and an exam can lose a test by a later
    # PATCH. Starting anyway stamped {section}_started_at, loaded an iframe with
    # `id=undefined`, and let the student's own countdown drain against nothing
    # until the reaper collected the empty paper and it was graded.
    from services.mock_exam_assignment_service import servable_skills
    if section == "listening":
        _guard_listening_scoring(exam.get("listening_test_id"), SittingConflictError)
    if section not in servable_skills(exam):
        raise SittingConflictError(
            f"Phần {section} chưa có đề trong kỳ test lại này — báo giáo viên. "
            "Đồng hồ của bạn chưa chạy."
        )
    _assert_retake_window_open({
        "open_from":  sitting.get("retake_open_from"),
        "open_until": sitting.get("retake_open_until"),
    })
    if sitting.get(_SUBMITTED_COL[section]):
        raise SittingConflictError(f"Phần {section} đã nộp.")

    started_col = f"{section}_started_at"
    if sitting.get(started_col):
        return sitting  # idempotent — clock already running

    # Plan 5.5 points 1–2: a back-to-back sitting has ONE start, its first
    # section; the server stamps every later one. No "start next section".
    if is_self_paced_chain(sitting, exam) and section != _sitting_sections(sitting, exam)[0]:
        raise SittingConflictError(
            "Các phần sau bắt đầu tự động ngay khi phần trước kết thúc."
        )

    # One clock at a time: block starting a DIFFERENT assigned section while one
    # is already started-but-unsubmitted. Two concurrent per-sitting clocks (a
    # double-click across "Bắt đầu" buttons, or a direct API call) would let the
    # section the runner ISN'T showing silently bleed time / be reaped unseen.
    for other in _sitting_sections(sitting, exam):
        if other != section and sitting.get(f"{other}_started_at") \
                and not sitting.get(_SUBMITTED_COL[other]):
            raise SittingConflictError(
                f"Đang làm phần {other} — nộp xong mới bắt đầu phần khác."
            )

    updates = {started_col: _now_iso()}
    if sitting["status"] == "registered":
        updates["status"] = "lrw_in_progress"
    # Repeat the read status so a concurrent void cannot start a new clock.
    resp = supabase_admin.table("mock_exam_sittings").update(updates).eq(
        "id", str(sitting_id),
    ).eq("status", sitting["status"]).is_(started_col, "null").execute()
    if not resp.data:
        fresh = get_sitting(sitting_id)
        if fresh and fresh["status"] == "void":
            raise SittingConflictError("Lượt thi đã bị huỷ — không thể bắt đầu phần thi.")
        # Someone stamped this clock between the read above and this write —
        # another tab, or a double-click. Idempotent, same as the guard above.
        return fresh or {**sitting, **updates}

    # THE OTHER HALF OF THE REASSIGNMENT RACE. `_refresh_open_sitting()` now
    # compare-and-sets on every clock being null, which covers the ordering
    # where the student started FIRST. The mirror image — this function reads
    # the old assigned_skills, the admin's refresh commits while every clock is
    # still null, and then this write lands — left the sitting with a running
    # clock for a skill the refreshed snapshot no longer includes: the runner
    # can hide the section the student is sitting, and completion/reaping
    # disagree about what is owed (Codex review, PR #845).
    #
    # PostgREST has no cross-table transaction, so close it by RE-READING the
    # authority we depend on and rolling the clock back if it moved.
    fresh = get_sitting(sitting_id) or {}
    if section not in _sitting_sections(fresh, exam):
        supabase_admin.table("mock_exam_sittings").update({started_col: None}).eq(
            "id", str(sitting_id),
        ).execute()
        logger.warning(
            "[mock-exam] sitting=%s start of %s rolled back — reassigned mid-start",
            sitting_id, section,
        )
        raise SittingConflictError(
            f"Phần {section} vừa bị gỡ khỏi bài test lại của bạn — tải lại trang."
        )

    logger.info("[mock-exam] sitting=%s retake section=%s started", sitting_id, section)
    return fresh or (resp.data[0] if resp.data else {**sitting, **updates})


def submit_section(
    sitting_id: str, user_id: str, section: str,
    task1_text: str = "", task2_text: str = "",
    *, base_saved_at: Any = _UNSET,
) -> dict:
    """Collect ONE section for this sitting — the sequential-model equivalent
    of the old all-at-once `submit_lrw`.

    Called when the section's shared clock hits 0 (client auto-submit; there
    is no early manual submit — see module docstring). For listening/reading
    the domain attempt must already be submitted (the runner's own submit,
    sealed via attach_attempt); this just stamps the sitting's collected-at
    timestamp. For writing, the text is saved (like submit_writing) and
    stamped in the same call. Idempotent per section. Once every section the
    exam configures is collected, finalises to `lrw_submitted` and reconciles
    the terminal state (same as the old submit_lrw's tail).
    """
    if section not in _LRW_ORDER:
        raise SittingConflictError(f"Section không hợp lệ: {clip_user_value(section)!r}")
    sitting = get_sitting(sitting_id)
    if not sitting:
        raise NotFoundError(f"Sitting {sitting_id} không tồn tại.")
    _assert_owner(sitting, user_id)
    if sitting["status"] in ("released", "void"):
        raise SittingConflictError(f"Sitting đang ở trạng thái {sitting['status']!r}.")

    col = _SUBMITTED_COL[section]
    if sitting.get(col):
        return sitting  # idempotent — already collected

    exam = get_published_exam_by_id(sitting["mock_exam_id"]) or {}
    if is_self_paced_chain(sitting, exam):
        # A section the server should already have started (the previous one
        # ended) gets its stamp first, so its submit is not refused as unstarted.
        sitting, _ = advance_self_paced(sitting, exam)
    _require_assigned_skill(sitting, section)
    if is_retake(exam):
        # Retake is self-paced: the section must be assigned + started, but the
        # student MAY finish early (no shared "who submits first" fairness rule).
        # The clock still auto-submits at 0 (client) and the reaper backstops a
        # closed tab.
        if section not in _sitting_sections(sitting, exam):
            raise SittingConflictError(f"Bạn không được gán phần {section}.")
        if not sitting.get(f"{section}_started_at"):
            raise SittingConflictError(f"Phần {section} chưa bắt đầu.")
    else:
        if (exam.get("active_section") or "not_started") != section:
            raise SittingConflictError(
                f"Phần {section} chưa được giám thị mở — không thể nộp bài."
            )
        if exam.get("collected_section") == section and section != "writing":
            # The papers for this section are already in. active_section is
            # deliberately unchanged during the pause, so the gate above cannot
            # see it — without this a student whose row the background sweep has
            # not reached yet could still submit into a collected section
            # (Codex adversarial review, 2026-07-26).
            #
            # WRITING IS EXEMPT, because for Writing this request IS the paper.
            # L/R answers are already persisted server-side answer-by-answer, so
            # refusing their submit costs nothing — the sweep grades exactly what
            # the student had. Writing's newest text exists ONLY here, and
            # refusing it threw away everything typed since the last 15s
            # autosave while the sweep promoted the older draft for grading.
            # submit_writing's own compare-and-set on writing_submitted_at is
            # the real boundary and still refuses anything arriving after the
            # sweep has claimed the sitting (Codex adversarial review, round 2).
            raise SittingConflictError(
                f"Phần {section} đã được thu bài — không nhận thêm bài nộp."
            )
        # No early manual submit: this endpoint only fires client-side at the
        # section's own clock hitting 0 — but it's a plain authenticated API
        # call, so enforce that server-side too (a small grace absorbs
        # client/server timing skew, not enough to game "who submits first").
        #
        # EXCEPT while the invigilator is collecting the section. Only Writing
        # gets past the guard above in that state, and the pause refuses its
        # drafts, so with time left on the clock this check also refused the one
        # request still carrying the newest text (item 568). Once the sweep has
        # completed there is nothing left to wait for and the check applies again.
        being_collected = (
            exam.get("collected_section") == section
            and exam.get("collection_sweep_completed_section") != section
        )
        remaining = section_time_remaining_seconds(exam, section)
        if not being_collected and (
            remaining is None or remaining > _EARLY_SUBMIT_GRACE_SECONDS
        ):
            raise SittingConflictError(
                f"Chưa hết giờ phần {section} — không thể nộp sớm."
            )

    # Flip registered → lrw_in_progress BEFORE the section-specific submit —
    # submit_writing itself gates on lrw_in_progress, so for a student whose
    # FIRST configured section is Writing (e.g. a writing-only exam) the flip
    # must happen first, not after.
    if sitting["status"] == "registered":
        supabase_admin.table("mock_exam_sittings").update({
            "status": "lrw_in_progress",
        }).eq("id", str(sitting_id)).eq("status", "registered").execute()
        sitting = {**sitting, "status": "lrw_in_progress"}

    if section == "writing":
        # submit_writing raises if Writing isn't the open section or is already
        # final — that propagates as-is (nothing further to validate here: an
        # empty essay is a valid, if weak, submission — not an error).
        # finalize=True so the payload and the submitted stamp land together;
        # see submit_writing for the race that two statements left open.
        if base_saved_at is _UNSET:
            sitting = submit_writing(
                sitting_id, user_id, task1_text, task2_text, finalize=True,
            )
        else:
            sitting = submit_writing(
                sitting_id, user_id, task1_text, task2_text, finalize=True,
                base_saved_at=base_saved_at,
            )
        _promote_writing_essays(sitting_id)
    else:
        _assert_prior_section_submitted(sitting, section)
        # SAME CLAIM PRIMITIVE AS THE SWEEP. A blind write here meant the two
        # writers were not actually serialised: a sweep could claim the stamp,
        # this submit could overwrite it with its own timestamp, and the sweep's
        # later rollback would then delete a real submission. Losing the race is
        # not an error — it means the paper is already in, which is exactly what
        # the student asked for (Codex adversarial review, 2026-07-26).
        won = supabase_admin.table("mock_exam_sittings").update(
            {col: _now_iso()},
        ).eq("id", str(sitting_id)).is_(col, "null").execute()
        if not won.data:
            logger.info(
                "[mock-exam] sitting=%s section=%s already collected — submit is a no-op",
                sitting_id, section,
            )
        sitting = get_sitting(sitting_id) or sitting
    logger.info("[mock-exam] sitting=%s section=%s collected", sitting_id, section)

    exam = get_published_exam_by_id(sitting["mock_exam_id"]) or {}
    sections = _sitting_sections(sitting, exam)   # retake → assigned, seq → configured
    if sections and all(sitting.get(_SUBMITTED_COL[s]) for s in sections):
        finalised, fresh = _finalise_lrw_sitting(
            sitting_id, exam or None, sitting=sitting,
        )
        if fresh.get("status") == "void":
            raise SittingConflictError("Lượt thi đã bị huỷ — không thể nộp phần thi.")
        if not finalised:
            return fresh
        logger.info("[mock-exam] sitting=%s LRW submitted", sitting_id)
        return _reconcile_terminal(sitting_id)
    return sitting


# Counters the runner reports. mock_exam_sittings.integrity has been reserved
# for exactly this since mig 146 ({blur_count, late_ms, resumes}) and nothing
# has ever written to it.
_INTEGRITY_COUNTERS = ("blur_count", "blur_seconds", "resumes", "offline_events")
# A single value can't be gamed downwards, but it also shouldn't grow without
# bound from a stuck client.
_INTEGRITY_MAX = 100000


def record_integrity(sitting_id: str, user_id: str, signals: dict) -> dict:
    """Merge soft integrity counters reported by the student's runner.

    INFORMATIONAL ONLY — the mig 146 comment is explicit that these never
    auto-penalise, and nothing here feeds a band. They exist so an examiner
    looking at a surprising result can see whether the tab was hidden for ten
    minutes or the connection died six times, instead of guessing.

    Counters are MONOTONIC (max, not sum): the client keeps its running total in
    localStorage so it survives a reload, and sending an absolute value makes
    the write idempotent under retries. Taking the max also means a client can
    never DECREASE its own record — which is the whole point of storing it
    server-side rather than trusting a report at submit time.
    """
    sitting = get_sitting(sitting_id)
    if not sitting:
        raise NotFoundError(f"Sitting {sitting_id} không tồn tại.")
    _assert_owner(sitting, user_id)
    if sitting["status"] in ("released", "void"):
        raise SittingConflictError(f"Sitting đang ở trạng thái {sitting['status']!r}.")

    # Sanitise here (junk is dropped, never raised — a soft signal must not be
    # able to break an exam), then merge in ONE statement. The old Python
    # read-modify-write let two overlapping reports both read the same value so
    # the SMALLER total could write last, and could clobber void_reason written
    # by a concurrent void_sitting (Codex review, PR #849).
    params: dict = {"p_sitting_id": str(sitting_id)}
    for key in _INTEGRITY_COUNTERS:
        raw = signals.get(key)
        if raw is None:
            continue
        try:
            value = int(raw)
        except (TypeError, ValueError):
            continue
        if value < 0:
            continue
        params[f"p_{key}"] = min(value, _INTEGRITY_MAX)

    res = supabase_admin.rpc("fn_merge_sitting_integrity", params).execute()
    return res.data or {}


def _topic_entry_title(entry: Any) -> str:
    if isinstance(entry, str):
        return entry.strip()
    if isinstance(entry, dict):
        return str(entry.get("title") or entry.get("topic") or "").strip()
    return ""


def _topic_entry_id(entry: Any) -> Optional[str]:
    if isinstance(entry, dict):
        raw = entry.get("topic_id") or entry.get("id")
        return str(raw).strip() if raw else None
    return None


def _normalize_topic_set(exam: Optional[dict]) -> dict:
    raw = (exam or {}).get("speaking_topic_set")
    return raw if isinstance(raw, dict) else {}


def resolve_mock_speaking_topic(exam: Optional[dict], part: int) -> Optional[str]:
    """Resolve the canonical Speaking topic string for a mock exam Part.

    - Part 1: up to 3 topic titles joined by ``|||`` (padded to 3 if 1–2 given).
    - Part 2: Part 2 topic title, or ``None`` if absent.
    - Part 3: explicit Part 3 topic title if set, else Part 2 topic title.
    """
    ts = _normalize_topic_set(exam)
    if part == 1:
        raw_p1 = ts.get("part1")
        entries = raw_p1 if isinstance(raw_p1, list) else ([raw_p1] if raw_p1 else [])
        titles = [t for t in (_topic_entry_title(e) for e in entries) if t]
        if not titles:
            return None
        if len(titles) < 3:
            titles = (titles + [titles[0]] * 3)[:3]
        return "|||".join(titles[:3])
    if part == 2:
        title = _topic_entry_title(ts.get("part2"))
        return title or None
    if part == 3:
        title = _topic_entry_title(ts.get("part3")) or _topic_entry_title(ts.get("part2"))
        return title or None
    return None


def resolve_mock_speaking_topic_specs(exam: Optional[dict], part: int) -> list[dict]:
    """Return deterministic ``[{"topic_id": str|None, "title": str}]`` specs for a Part."""
    ts = _normalize_topic_set(exam)
    if part == 1:
        raw_p1 = ts.get("part1")
        entries = raw_p1 if isinstance(raw_p1, list) else ([raw_p1] if raw_p1 else [])
        specs = []
        for entry in entries:
            title = _topic_entry_title(entry)
            if title:
                specs.append({"topic_id": _topic_entry_id(entry), "title": title})
        if not specs:
            return []
        if len(specs) < 3:
            specs = (specs + [specs[0]] * 3)[:3]
        return specs[:3]
    if part == 2:
        entry = ts.get("part2")
        title = _topic_entry_title(entry)
        return [{"topic_id": _topic_entry_id(entry), "title": title}] if title else []
    if part == 3:
        entry = ts.get("part3") if _topic_entry_title(ts.get("part3")) else ts.get("part2")
        title = _topic_entry_title(entry)
        return [{"topic_id": _topic_entry_id(entry), "title": title}] if title else []
    return []


def extract_mock_snapshot_questions(
    exam: Optional[dict],
    part: int,
    session_id: str,
) -> Optional[list[dict]]:
    """Read snapshotted Speaking questions from ``speaking_topic_set`` (written by PR 2).

    Returns exact-count rows (9 for Part 1 with ``subtopic``, 1 for Part 2, 5 for Part 3)
    when a complete snapshot exists, else ``None`` so callers fall back to library lookup.
    """
    ts = _normalize_topic_set(exam)
    if part == 1:
        raw_p1 = ts.get("part1")
        if not isinstance(raw_p1, list) or len(raw_p1) < 3:
            return None
        rows: list[dict] = []
        order = 1
        for entry in raw_p1[:3]:
            if not isinstance(entry, dict):
                return None
            qs = entry.get("questions")
            subtopic = _topic_entry_title(entry)
            if not isinstance(qs, list) or len(qs) < 3 or not subtopic:
                return None
            for q in qs[:3]:
                q_text = str((q or {}).get("question_text") or "").strip() if isinstance(q, dict) else ""
                if not q_text:
                    return None
                rows.append({
                    "session_id": session_id,
                    "part": 1,
                    "order_num": order,
                    "question_text": q_text,
                    "question_type": (q.get("question_type") or "personal"),
                    "cue_card_bullets": None,
                    "cue_card_reflection": None,
                    "subtopic": subtopic,
                })
                order += 1
        return rows if len(rows) == 9 else None
    if part == 2:
        entry = ts.get("part2")
        if not isinstance(entry, dict):
            return None
        qs = entry.get("questions")
        card = qs[0] if isinstance(qs, list) and qs and isinstance(qs[0], dict) else (
            entry.get("cue_card") if isinstance(entry.get("cue_card"), dict) else entry
        )
        q_text = str(card.get("question_text") or "").strip() if isinstance(card, dict) else ""
        if not q_text:
            return None
        return [{
            "session_id": session_id,
            "part": 2,
            "order_num": 1,
            "question_text": q_text,
            "question_type": card.get("question_type") or "cuecard",
            "cue_card_bullets": card.get("cue_card_bullets"),
            "cue_card_reflection": card.get("cue_card_reflection"),
        }]
    if part == 3:
        entry = ts.get("part3") if isinstance(ts.get("part3"), dict) and isinstance(ts["part3"].get("questions"), list) else ts.get("part2")
        if not isinstance(entry, dict):
            return None
        qs = entry.get("questions")
        if not isinstance(qs, list) or len(qs) < 5:
            return None
        rows = []
        for idx, q in enumerate(qs[:5], start=1):
            q_text = str((q or {}).get("question_text") or "").strip() if isinstance(q, dict) else ""
            if not q_text:
                return None
            rows.append({
                "session_id": session_id,
                "part": 3,
                "order_num": idx,
                "question_text": q_text,
                "question_type": q.get("question_type") or "discussion",
                "cue_card_bullets": None,
                "cue_card_reflection": None,
            })
        return rows if len(rows) == 5 else None
    return None


def validate_sitting_for_speaking(sitting_id: str, user_id: str) -> dict:
    """Canonical admission check for mock-exam Speaking (Mục 847).

    Verifies: sitting exists, belongs to ``user_id``, assigns ``speaking``,
    is sealed (not released/void), and has not yet recorded Speaking completion.
    """
    sitting = get_sitting(sitting_id)
    if not sitting:
        raise NotFoundError(f"Sitting {sitting_id} không tồn tại.")
    _assert_owner(sitting, user_id)
    _require_assigned_skill(sitting, "speaking")
    if sitting["status"] in ("released", "void") or not sitting.get("sealed"):
        raise SittingConflictError("Kỳ thi không nhận thêm bài Speaking.")
    if sitting.get("speaking_completed_at"):
        raise SittingConflictError("Bài Speaking của kỳ thi đã được ghi nhận.")
    return sitting


def deterministic_mock_speaking_session_id(
    sitting_id: str,
    user_id: str,
    attempt_no: int,
) -> str:
    """Derive a server-secret-keyed deterministic UUID for mock Speaking Part 1."""
    import hashlib
    import hmac
    from config import settings

    raw_secret = str(settings.SUPABASE_SERVICE_KEY or "").strip()
    if not raw_secret:
        raise RuntimeError("mock_speaking_session_secret_missing")
    secret = raw_secret.encode("utf-8")
    msg = f"mock-speaking-p1:{sitting_id}:{user_id}:{int(attempt_no)}".encode("utf-8")
    digest = bytearray(hmac.new(secret, msg, hashlib.sha256).digest()[:16])
    digest[6] = (digest[6] & 0x0F) | 0x50
    digest[8] = (digest[8] & 0x3F) | 0x80
    return str(UUID(bytes=bytes(digest)))


_SUBMITTED_SPEAKING_STATUSES = frozenset({"submitted", "completed", "analysis_failed"})


def _sibling_part_expired(siblings: list[dict], *, now: Optional[datetime] = None) -> bool:
    """True when any ``in_progress`` sibling part in the same attempt has expired."""
    from services.active_player_lifecycle import is_resume_active

    return any(
        p.get("status") == "in_progress" and not is_resume_active(p, now=now)
        for p in siblings
    )


def _submitted_attempt_session_ids(siblings: list[dict]) -> list[str]:
    """Return ``[p1, p2, p3]`` IDs iff all 3 parts of an attempt are submitted/completed/failed."""
    by_part: dict[int, dict] = {}
    for row in siblings:
        try:
            part_num = int(row.get("part") or 0)
        except (TypeError, ValueError):
            continue
        if part_num in (1, 2, 3) and row.get("status") in _SUBMITTED_SPEAKING_STATUSES:
            by_part.setdefault(part_num, row)
    if set(by_part) == {1, 2, 3}:
        return [str(by_part[p]["id"]) for p in (1, 2, 3)]
    return []


def find_mock_speaking_part1_state(
    sitting_id: str,
    user_id: str,
    *,
    now: Optional[datetime] = None,
) -> dict:
    """Inspect every Part 1 session (and its attempt siblings) without expiry/status filter.

    - Only ``status == 'in_progress'`` rows past ``resume_expires_at`` (or paired
      with an expired ``in_progress`` sibling part) count toward ``expired_count``.
    - ``submitted``, ``completed``, and ``analysis_failed`` rows are NEVER counted
      as expired. When all 3 parts of an attempt are in those statuses,
      ``already_submitted`` is True with ``submitted_session_ids`` ordered 1..3 so
      both ``speaking_resume`` and ``POST /sessions`` reconcile via
      ``record_speaking`` instead of starting a new attempt.
    """
    from services.active_player_lifecycle import is_resume_active

    rows = (
        supabase_admin.table("sessions")
        .select(
            "id, mode, part, topic, started_at, status, sitting_id, "
            "class_assignment_item_id, full_test_attempt_id, resume_expires_at"
        )
        .eq("user_id", str(user_id))
        .eq("sitting_id", str(sitting_id))
        .eq("mode", "test_full")
        .eq("part", 1)
        .execute()
    ).data or []
    rows.sort(key=lambda r: str(r.get("started_at") or ""), reverse=True)

    attempt_ids = sorted({
        str(r["full_test_attempt_id"])
        for r in rows
        if r.get("full_test_attempt_id")
    })
    siblings_by_attempt: dict[str, list[dict]] = {}
    for i in range(0, len(attempt_ids), 100):
        chunk = attempt_ids[i:i + 100]
        sib_rows = (
            supabase_admin.table("sessions")
            .select("id, part, status, full_test_attempt_id, resume_expires_at")
            .eq("user_id", str(user_id))
            .eq("sitting_id", str(sitting_id))
            .eq("mode", "test_full")
            .in_("full_test_attempt_id", chunk)
            .execute()
        ).data or []
        for sib in sib_rows:
            aid = str(sib.get("full_test_attempt_id") or "")
            if aid:
                siblings_by_attempt.setdefault(aid, []).append(sib)

    active_part1 = None
    expired_count = 0
    submitted_session_ids: list[str] = []
    for row in rows:
        status = row.get("status")
        aid = str(row.get("full_test_attempt_id") or "")
        sibs = siblings_by_attempt.get(aid, []) if aid else []
        if status in _SUBMITTED_SPEAKING_STATUSES:
            if not submitted_session_ids and sibs:
                submitted_session_ids = _submitted_attempt_session_ids(sibs)
            continue
        if status != "in_progress":
            continue
        if is_resume_active(row, now=now) and not _sibling_part_expired(sibs, now=now):
            if active_part1 is None:
                active_part1 = row
        else:
            expired_count += 1
    return {
        "active_part1": active_part1,
        "expired_count": expired_count,
        "had_expired_speaking": expired_count > 0 and active_part1 is None and not submitted_session_ids,
        "already_submitted": bool(submitted_session_ids),
        "submitted_session_ids": submitted_session_ids,
    }


def resolve_mock_speaking_action(
    sitting_id: str,
    user_id: str,
    *,
    now: Optional[datetime] = None,
) -> dict:
    """Single decision function shared by ``speaking_resume`` and ``POST /sessions``."""
    state = find_mock_speaking_part1_state(sitting_id, user_id, now=now)
    if state["active_part1"]:
        action = "resume"
    elif state["already_submitted"]:
        action = "already_submitted"
    elif state["had_expired_speaking"]:
        action = "expired_restart"
    else:
        action = "start"
    return {**state, "action": action}


def sitting_speaking_resume_summary(
    sitting_id: str,
    user_id: str,
    *,
    now: Optional[datetime] = None,
) -> dict:
    """Return UI state for Start vs Continue Speaking, submitted reconcile, or 24h expiry notice."""
    decision = resolve_mock_speaking_action(sitting_id, user_id, now=now)
    if decision["action"] == "resume":
        return {
            "has_in_progress": True,
            "expired_restart": False,
            "session_id": str(decision["active_part1"]["id"]),
        }
    if decision["action"] == "already_submitted":
        sids = list(decision["submitted_session_ids"])
        try:
            record_speaking(sitting_id, user_id, sids)
        except Exception as exc:  # noqa: BLE001
            logger.warning(
                "[mock-exam] failed reconciling submitted speaking sitting=%s: %s",
                sitting_id, exc,
            )
        return {
            "has_in_progress": False,
            "expired_restart": False,
            "session_id": None,
            "already_submitted": True,
            "submitted_session_ids": sids,
        }
    return {
        "has_in_progress": False,
        "expired_restart": decision["action"] == "expired_restart",
        "session_id": None,
    }


def bind_session_to_sitting(session_id: str, user_id: str, sitting_id: str) -> None:
    """Link a speaking session to a sitting AT CREATION (before any response is
    graded), so per-response grading is sealed from the first answer.

    Validated: the sitting must exist, belong to the caller, assign speaking,
    be sealed (not released/void), and not already have Speaking recorded."""
    validate_sitting_for_speaking(sitting_id, user_id)
    supabase_admin.table("sessions").update({
        "sitting_id": str(sitting_id),
    }).eq("id", str(session_id)).eq("user_id", str(user_id)).execute()


def record_speaking(sitting_id: str, user_id: str, session_ids: list[str]) -> dict:
    """Mark speaking complete for the sitting.

    Validated (the endpoint is student-authenticated): session_ids must be
    non-empty, every session must exist, belong to the sitting's owner, AND
    already be linked to THIS sitting — i.e. created within it via
    bind_session_to_sitting, so its per-response grading was sealed. We do NOT
    post-hoc link here (that would seal only the read, after feedback already
    leaked during grading). Then reconciles the terminal state.
    """
    sitting = get_sitting(sitting_id)
    if not sitting:
        raise NotFoundError(f"Sitting {sitting_id} không tồn tại.")
    _assert_owner(sitting, user_id)
    _require_assigned_skill(sitting, "speaking")
    if sitting["status"] in ("released", "void"):
        raise SittingConflictError(f"Sitting đang ở trạng thái {sitting['status']!r}.")

    ids = [str(s) for s in (session_ids or [])]
    if not ids:
        raise SittingConflictError("Chưa có bài Speaking để nộp.")
    rows = supabase_admin.table("sessions").select(
        "id, user_id, sitting_id, status",
    ).in_("id", ids).execute()
    found = {r["id"]: r for r in (rows.data or [])}
    # A session only counts if the student actually spoke — it must carry ≥1
    # response, not be a bare in_progress shell.
    resp_rows = supabase_admin.table("responses").select(
        "session_id",
    ).in_("session_id", ids).execute()
    have_response = {r["session_id"] for r in (resp_rows.data or [])}
    for sid in ids:
        r = found.get(sid)
        if not r or str(r.get("user_id")) != str(sitting["user_id"]):
            raise PermissionError("Bài Speaking không hợp lệ hoặc không thuộc về thí sinh.")
        if str(r.get("sitting_id")) != str(sitting_id):
            raise SittingConflictError(
                "Bài Speaking phải được tạo trong kỳ thi này (để chấm kín)."
            )
        if r.get("status") == "in_progress" or sid not in have_response:
            raise SittingConflictError(
                "Bài Speaking chưa hoàn thành (chưa nộp hoặc chưa có phần nói)."
            )

    recorded = supabase_admin.table("mock_exam_sittings").update({
        "speaking_session_ids": ids,
        "speaking_completed_at": _now_iso(),
    }).eq("id", str(sitting_id)).not_.in_(
        "status", ["under_review", "grading", "released", "void"],
    ).execute()
    if not recorded.data:
        raise SittingConflictError("Trạng thái lượt thi vừa thay đổi — tải lại trang.")
    logger.info(
        "[mock-exam] sitting=%s speaking recorded (%d sessions)",
        sitting_id, len(ids),
    )
    return _reconcile_terminal(sitting_id)


class SpeakingIncompleteError(SittingConflictError):
    """409 when admin_record_speaking finds missing or active in-progress parts."""

    def __init__(
        self,
        message: str,
        *,
        missing_parts: list[int],
        in_progress_parts: list[int],
    ):
        super().__init__(message)
        self.missing_parts = sorted(set(missing_parts))
        self.in_progress_parts = sorted(set(in_progress_parts))

    def to_detail(self) -> dict:
        return {
            "error_code": "speaking_incomplete",
            "message": str(self),
            "missing_parts": self.missing_parts,
            "in_progress_parts": self.in_progress_parts,
        }


def _speaking_part_num(row: dict) -> int | None:
    try:
        part_num = int(row.get("part") or 0)
    except (TypeError, ValueError):
        return None
    return part_num if part_num in (1, 2, 3) else None


def admin_record_speaking(
    sitting_id: str,
    admin_id: str,
    *,
    allow_partial: bool = False,
    now: Optional[datetime] = None,
) -> dict:
    """Unstick a sitting whose Speaking never got reported (A5 / Mục 914).

    Always checks required parts {1, 2, 3} (never inferred from exam config):
    - Active (non-expired) ``in_progress`` sessions anywhere in the sitting block
      unless ``allow_partial=True``, returning 409 ``speaking_incomplete`` with
      ``in_progress_parts`` and ``missing_parts``.
    - Expired ``in_progress`` sessions count as missing, not active.
    - Prefers the newest attempt whose responded sessions cover all 3 parts;
      otherwise falls back to the newest attempt with any responded session
      (never mixing two attempts). Legacy rows without ``full_test_attempt_id``
      keep their existing grouping.
    """
    from services.active_player_lifecycle import is_resume_active

    sitting = get_sitting(sitting_id)
    if not sitting:
        raise NotFoundError(f"Sitting {sitting_id} không tồn tại.")
    _require_assigned_skill(sitting, "speaking")
    if sitting["status"] in ("released", "void"):
        raise SittingConflictError(f"Sitting đang ở trạng thái {sitting['status']!r}.")
    if sitting.get("speaking_completed_at"):
        # IDEMPOTENT, BUT STILL RECONCILE. The speaking stamp and the terminal
        # transition are separate writes: if the stamp committed and the status
        # transition then failed transiently, returning here reported success
        # while the sitting stayed `speaking_pending` with no review row — and
        # this admin recovery, the last-resort unstick, could never fix it
        # (Codex review, PR #847).
        return _reconcile_terminal(sitting_id) or sitting

    rows = supabase_admin.table("sessions").select(
        "id, status, part, started_at, resume_expires_at, full_test_attempt_id",
    ).eq(
        "sitting_id", str(sitting_id),
    ).execute().data or []

    # Active (non-expired) in_progress parts block recording unless allow_partial=True,
    # even if an older attempt already has all 3 parts. Expired in_progress rows count
    # as missing, not in_progress.
    in_progress_parts = sorted({
        p
        for r in rows
        if r.get("status") == "in_progress"
        and is_resume_active(r, now=now)
        and (p := _speaking_part_num(r)) is not None
    })

    # Mục 847 + 914: never mix sessions across two attempts.
    completed_rows = [r for r in rows if r.get("status") != "in_progress"]
    all_ids = [r["id"] for r in completed_rows]
    have: set = set()
    if all_ids:
        resp = supabase_admin.table("responses").select("session_id").in_(
            "session_id", all_ids,
        ).execute().data or []
        have = {r["session_id"] for r in resp}

    by_attempt: dict[str, list[dict]] = {}
    for r in completed_rows:
        aid = r.get("full_test_attempt_id")
        if aid:
            by_attempt.setdefault(str(aid), []).append(r)

    chosen_rows: list[dict] = []
    if by_attempt:
        def _attempt_sort_key(item: tuple[str, list[dict]]) -> str:
            part_rows = item[1]
            p1 = [r for r in part_rows if r.get("part") == 1]
            anchor = p1 if p1 else part_rows
            return max((str(r.get("started_at") or "") for r in anchor), default="")

        sorted_attempts = sorted(by_attempt.items(), key=_attempt_sort_key, reverse=True)
        # 1) Prefer the newest attempt with responses covering all 3 parts {1, 2, 3}.
        for _aid, part_rows in sorted_attempts:
            cand_rows = [r for r in part_rows if r["id"] in have]
            cand_parts = {p for r in cand_rows if (p := _speaking_part_num(r)) is not None}
            if cand_parts >= {1, 2, 3}:
                chosen_rows = cand_rows
                break
        # 2) Otherwise fall back to the newest attempt with any responded session.
        if not chosen_rows:
            for _aid, part_rows in sorted_attempts:
                cand_rows = [r for r in part_rows if r["id"] in have]
                if cand_rows:
                    chosen_rows = cand_rows
                    break
    else:
        chosen_rows = [r for r in completed_rows if r["id"] in have]

    ids = [r["id"] for r in chosen_rows]
    present_parts = {p for r in chosen_rows if (p := _speaking_part_num(r)) is not None}
    missing_parts = sorted({1, 2, 3} - present_parts)

    if not ids:
        if in_progress_parts and not allow_partial:
            in_prog_txt = ", ".join(f"Part {p}" for p in in_progress_parts)
            raise SpeakingIncompleteError(
                f"Học viên đang làm {in_prog_txt}.",
                missing_parts=[1, 2, 3],
                in_progress_parts=in_progress_parts,
            )
        raise SittingConflictError(
            "Kỳ thi này chưa có bài Speaking nào hoàn thành để ghi nhận."
        )

    if (missing_parts or in_progress_parts) and not allow_partial:
        parts_msg = []
        if in_progress_parts:
            parts_msg.append(f"Học viên đang làm {', '.join(f'Part {p}' for p in in_progress_parts)}.")
        if missing_parts:
            have_txt = ", ".join(f"Part {p}" for p in sorted(present_parts)) if present_parts else "chưa có Part nào"
            miss_txt = ", ".join(f"Part {p}" for p in missing_parts)
            parts_msg.append(f"Mới có {have_txt}. Còn thiếu {miss_txt}.")
        raise SpeakingIncompleteError(
            " ".join(parts_msg),
            missing_parts=missing_parts,
            in_progress_parts=in_progress_parts,
        )

    stamped = supabase_admin.table("mock_exam_sittings").update({
        "speaking_session_ids":  ids,
        "speaking_completed_at": _now_iso(),
    }).eq("id", str(sitting_id)).not_.in_("status", ["released", "void"]).is_(
        "speaking_completed_at", "null",
    ).execute()
    if not stamped.data:
        raise SittingConflictError("Lượt thi vừa thay đổi hoặc đã ghi nhận Speaking — tải lại trang.")
    logger.info(
        "[mock-exam] sitting=%s speaking recorded by ADMIN=%s (%d sessions, allow_partial=%s, missing_parts=%s, in_progress_parts=%s)",
        sitting_id, admin_id, len(ids), allow_partial, missing_parts, in_progress_parts,
    )
    result = _reconcile_terminal(sitting_id)
    if missing_parts and isinstance(result, dict):
        return {**result, "missing_parts": missing_parts}
    return result


def _reconcile_terminal(sitting_id: str, exam: Optional[dict] = None) -> dict:
    """Flip to all_submitted (+ create review) once LRW and speaking are both in.

    Order-independent: whether speaking came first or LRW first, this converges.
    Never downgrades a sitting already claimed for review or beyond.

    `exam` lets a SWEEP hand over the snapshot it already holds. Called once per
    collected sitting, its own lookup was the remaining per-sitting round-trip
    in the reaper's loop (Codex review, PR #851). The single-sitting callers —
    the student submit paths — pass nothing and it looks the exam up.
    """
    sitting = get_sitting(sitting_id)
    if not sitting:
        return {}
    if sitting["status"] == "all_submitted":
        # REPAIR ONLY — never re-derive the status from here. The transition to
        # all_submitted and the review insert are two calls, so a failure
        # between them left a sitting that is terminal with NO review row: the
        # admin queue never shows it, and every path that could fix it bails on
        # the status. Creating the review is idempotent (one_review_per_sitting),
        # so simply asking for it again converges (Codex review, PR #853).
        #
        # Re-deriving would be actively unsafe: a sitting whose speaking stamp
        # is missing computes `speaking_pending`, which is a DOWNGRADE out of a
        # terminal state.
        _ensure_review(sitting)
        return sitting
    if sitting["status"] not in _PRE_REVIEW:
        return sitting

    # "LRW done" = every section THIS sitting must do is submitted. For retake
    # that's the assigned skills (a retaker may do only Writing, or only L+R);
    # for sequential it's the exam's configured sections. Keying on the writing
    # column alone would be wrong for a retaker not assigned Writing.
    if exam is None:
        exam = get_published_exam_by_id(sitting["mock_exam_id"]) or {}
    sections = _sitting_sections(sitting, exam)
    speaking_required = _speaking_required(sitting, exam)
    lrw_done = (bool(sections) or speaking_required) and all(sitting.get(_SUBMITTED_COL[s]) for s in sections)
    speaking_done = (bool(sitting.get("speaking_completed_at"))
                     if speaking_required else True)

    if lrw_done and speaking_done:
        new_status = "all_submitted"
    elif lrw_done and not speaking_done:
        new_status = "speaking_pending"
    else:
        return sitting  # speaking-only-so-far or nothing terminal yet

    if new_status != sitting["status"]:
        if sitting["status"] in ("registered", "lrw_in_progress"):
            held = _hold_ungraded_live_sittings(
                [sitting],
                exams={str(sitting["mock_exam_id"]): exam} if exam else None,
            )
            if str(sitting["id"]) in held:
                return get_sitting(sitting_id) or sitting
        transitioned = supabase_admin.table("mock_exam_sittings").update({
            "status": new_status,
        }).eq("id", str(sitting_id)).eq("status", sitting["status"]).execute()
        if not transitioned.data:
            # Another reconciler may already have reached the same state (or
            # review may have advanced it). Return that committed success;
            # the winner owns review creation. A void is still a conflict.
            fresh = get_sitting(sitting_id) or {}
            if fresh.get("status") in (new_status, "all_submitted", "under_review", "released"):
                return fresh
            raise SittingConflictError("Trạng thái lượt thi vừa thay đổi — tải lại trang.")
        sitting = transitioned.data[0]

    if new_status == "all_submitted":
        _ensure_review(sitting)
    return sitting


def _ensure_review(sitting: dict) -> None:
    """Queue this sitting's review row. Idempotent — the one_review_per_sitting
    UNIQUE constraint makes a duplicate call return the existing row, which is
    what lets both the forward transition and the repair path call it freely."""
    from services import mock_review_workflow  # local import avoids cycle
    try:
        ai_draft = assemble_ai_draft(sitting)
    except Exception:  # noqa: BLE001 — drafting must never block finalisation
        logger.exception("[mock-exam] ai_draft assembly failed sitting=%s", sitting["id"])
        ai_draft = {}
    review = mock_review_workflow.create_review(sitting["id"], ai_draft=ai_draft)
    # The terminal UPDATE and review INSERT are separate requests. Void can
    # finish between them, finding no review to cancel. Check AFTER insertion
    # so either void sees the row or this path cancels it, including a claim
    # that raced the check. release_results independently refuses void sittings.
    fresh = get_sitting(sitting["id"]) or {}
    if fresh.get("status") == "void":
        supabase_admin.table("mock_exam_reviews").update({
            "status": "void",
        }).eq("id", str(review["id"])).not_.in_("status", ["released", "void"]).execute()
        raise SittingConflictError("Lượt thi đã bị huỷ — không thể đưa vào hàng đợi chấm.")
    logger.info("[mock-exam] sitting=%s all_submitted → review queued", sitting["id"])


def assemble_ai_draft(sitting: dict) -> dict:
    """Best-effort gather of AI nháp bands from the domain tables.

    Read-only, never authoritative. Failures are swallowed by the caller — the
    admin can still review from the raw attempts if drafting is incomplete.
    """
    draft: dict = {}

    la = sitting.get("listening_attempt_id")
    if la:
        r = supabase_admin.table("listening_test_attempts").select(
            "score, band_estimate",
        ).eq("id", str(la)).limit(1).execute()
        if r.data:
            draft["listening"] = {
                "raw": r.data[0].get("score"),
                "band": r.data[0].get("band_estimate"),
            }
    ra = sitting.get("reading_attempt_id")
    if ra:
        r = supabase_admin.table("reading_test_attempts").select(
            "score, band_estimate",
        ).eq("id", str(ra)).limit(1).execute()
        if r.data:
            draft["reading"] = {
                "raw": r.data[0].get("score"),
                "band": r.data[0].get("band_estimate"),
            }
    return draft


_EXAM_WRITABLE = {
    "code", "title", "exam_mode", "listening_test_id", "reading_test_id",
    "writing_task1_prompt_id", "writing_task2_prompt_id", "speaking_topic_set",
    "total_minutes", "reading_minutes", "writing_minutes",
    "open_from", "open_until", "cohort_id",
    "review_sla_days", "status",
    "web_explanation_mode", "web_explanation_content_version",
    "post_test_capture_required",
}
# Columns migration 445 adds (MOCKORG-0086). Written only through PATCH, and
# the admin router refuses them while the ``mock_exam_audiences`` flag is off,
# so an unmigrated database never receives them. The create RPC does not know
# them, so create never forwards them.
_EXAM_445_FIELDS = {"skills", "allow_early_advance", "starts_at", "draft_state"}
_EXAM_WRITABLE = _EXAM_WRITABLE | _EXAM_445_FIELDS


def admin_list_exams() -> list[dict]:
    """Read persisted exam rows and Review scope from one database snapshot."""
    receipt = supabase_admin.rpc("fn_admin_mock_exams_with_review_eligibility", {}).execute().data
    if isinstance(receipt, list) and len(receipt) == 1:
        receipt = receipt[0]
    if isinstance(receipt, dict) and set(receipt) == {"fn_admin_mock_exams_with_review_eligibility"}:
        receipt = receipt["fn_admin_mock_exams_with_review_eligibility"]
    if not isinstance(receipt, dict) or not isinstance(receipt.get("exams"), list):
        raise RuntimeError("Review eligibility receipt is unavailable.")
    rows = receipt["exams"]
    ids = [row.get("id") for row in rows if isinstance(row, dict)]
    if (len(ids) != len(rows)
            or any(not isinstance(row.get("id"), str) or not row["id"]
                   or not isinstance(row.get("review_eligible"), bool) for row in rows)
            or len(ids) != len(set(ids))):
        raise RuntimeError("Review eligibility receipt is malformed.")
    return rows


# Writing prompts retain the sealed-paper behavior from migration 170. Reading
# and Listening visibility is now an explicit, independent choice (mig 258).
_SEALED_WRITING_CONTENT_COLS = (
    ("writing_task1_prompt_id",  "writing_prompts"),
    ("writing_task2_prompt_id",  "writing_prompts"),
)


def _exam_content_row(table: str, content_id, columns: str) -> Optional[dict]:
    """Read one configured paper while failing closed on lookup uncertainty.

    Publishing/opening a timed exam is an operational gate: a database error is
    not evidence that the paper is ready.  Keep this helper deliberately small
    so every caller gets the same truth instead of reimplementing a weaker UI
    check.
    """
    try:
        response = supabase_admin.table(table).select(columns).eq(
            "id", str(content_id),
        ).limit(1).execute()
    except Exception as exc:  # noqa: BLE001
        logger.exception(
            "[mock-exam] content readiness lookup failed table=%s id=%s",
            table, content_id,
        )
        raise ValueError(
            "Không kiểm tra được nội dung đề thi lúc này — chưa thể publish hoặc "
            "mở kỳ thi. Thử lại sau giây lát."
        ) from exc
    return response.data[0] if response.data else None


# What a mock exam may use. Short papers are allowed on purpose: an exam is any
# combination the teacher picks, not only the full IELTS format. Listening
# "practice" and "drill" rows stay out: they belong to self-study, whose flows
# check answers or restart attempts while the student works.
MOCK_LISTENING_TYPES = ("full", "mini")
MOCK_READING_TYPES = ("full", "mini")
MOCK_WRITING_TYPES = ("task1_academic", "task1_general", "task2")


def _paper_answer_key(skill: str, test_id) -> tuple[set[int], set[int]]:
    """(question numbers of the paper, those the grader has an answer for).

    Uses the grader's own collector, so "has an answer" means the same here and
    at marking time. A failed read raises: it is not proof of an empty paper.
    """
    from services import mock_correction_service

    try:
        if skill == "reading":
            from services import reading_test_grader as grader
            parents = (supabase_admin.table("reading_passages").select("id")
                       .eq("test_id", str(test_id)).eq("library", "l3_test")
                       .execute().data) or []
            table, column = "reading_questions", "passage_id"
            columns = "q_num,question_type,prompt,payload,answer,passage_id"
        else:
            from services import listening_test_grader as grader
            parents = (supabase_admin.table("listening_content").select("id")
                       .eq("test_id", str(test_id)).execute().data) or []
            table, column, columns = "listening_exercises", "content_id", "payload"
        rows = (supabase_admin.table(table).select(columns)
                .in_(column, [row["id"] for row in parents])
                .execute().data or []) if parents else []
        key = grader.collect_answer_key(rows)

        def answered(items: list[dict]) -> set[int]:
            return {
                item["q_num"] for item in items
                if item.get("q_num") is not None and (
                    item.get("answer") not in (None, "", [])
                    or item.get("alternatives") or item.get("keep_change_action")
                    or item.get("scoring") == "self_check")
            }

        questions = {item["q_num"] for item in key if item.get("q_num") is not None}
        if skill == "listening":
            questions |= {
                question["q_num"] for row in rows
                for question in ((row.get("payload") or {}).get("questions") or [])
                if isinstance(question, dict) and isinstance(question.get("q_num"), int)
            }
        with_answer = answered(key)
        if questions - with_answer:
            # A question may get its answer only from a reviewed override.
            with_answer = answered(mock_correction_service.apply_scoring_overrides(
                skill, str(test_id), key))
    except Exception as exc:  # noqa: BLE001
        logger.exception("[mock-exam] answer key check failed skill=%s test=%s", skill, test_id)
        raise ValueError(
            "Không kiểm tra được đáp án của đề thi lúc này — chưa thể publish hoặc "
            "mở kỳ thi. Thử lại sau giây lát."
        ) from exc
    return questions, with_answer


def _exam_content_readiness_issues(
    exam: dict,
    sections: Optional[tuple[str, ...]] = None,
) -> list[str]:
    """Return concrete reasons a configured timed section cannot be served.

    The admin pickers are convenience filters, not security/correctness gates:
    stale tabs and direct API calls can still submit old IDs.  The canonical
    service therefore re-checks the referenced rows before publish/open and
    immediately before a shared clock starts.
    """
    wanted = set(sections or tuple(_configured_sections(exam)))
    issues: list[str] = []
    short_papers: set[str] = set()  # papers whose size is their own, not 40

    # No format is required, but an exam with nothing in it is a setup mistake.
    if sections is None and not any(exam.get(column) for column in (
        "listening_test_id", "reading_test_id",
        "writing_task1_prompt_id", "writing_task2_prompt_id", "speaking_topic_set",
    )):
        issues.append("Kỳ thi chưa có đề nào")

    if "listening" in wanted and exam.get("listening_test_id"):
        row = _exam_content_row(
            "listening_tests",
            exam["listening_test_id"],
            "id,status,test_type,full_audio_storage_path,assembled_audio_storage_path,"
            "full_audio_duration_seconds",
        )
        if not row:
            issues.append("Listening không còn tồn tại")
        else:
            if row.get("status") != "published":
                issues.append("Listening chưa được publish")
            if row.get("test_type") == "mini":
                short_papers.add("listening")
            if row.get("test_type") not in MOCK_LISTENING_TYPES:
                issues.append("Listening là bài luyện tập, không dùng cho kỳ thi được")
            if not (
                str(row.get("assembled_audio_storage_path") or "").strip()
                or str(row.get("full_audio_storage_path") or "").strip()
            ):
                issues.append("Listening chưa có audio phát được")
            try:
                duration = int(row.get("full_audio_duration_seconds") or 0)
            except (TypeError, ValueError):
                duration = 0
            if duration <= 0:
                issues.append("Listening chưa có thời lượng audio hợp lệ")

    if "reading" in wanted and exam.get("reading_test_id"):
        row = _exam_content_row(
            "reading_tests", exam["reading_test_id"], "id,status,test_type",
        )
        if not row:
            issues.append("Reading không còn tồn tại")
        else:
            if row.get("status") != "published":
                issues.append("Reading chưa được publish")
            if row.get("test_type") == "mini":
                short_papers.add("reading")
            if row.get("test_type") not in MOCK_READING_TYPES:
                issues.append("Reading không phải loại đề dùng cho kỳ thi được")

    # Cambridge item-level serving gates are additive: legacy papers have no
    # rows and keep the old readiness contract; imported papers with a known
    # matcher/audio defect cannot enter an auto-scored mock.
    from services import mock_correction_service
    for skill, column, label in (
        ("listening", "listening_test_id", "Listening"),
        ("reading", "reading_test_id", "Reading"),
    ):
        test_id = exam.get(column)
        if skill in wanted and test_id:
            questions, with_answer = _paper_answer_key(skill, test_id)
            if not questions:
                issues.append(f"{label} chưa có câu hỏi nào")
            elif missing := sorted(questions - with_answer):
                shown = ", ".join(str(number) for number in missing[:5])
                more = f" và {len(missing) - 5} câu khác" if len(missing) > 5 else ""
                issues.append(f"{label} còn câu chưa có đáp án: câu {shown}{more}")
            blockers = mock_correction_service.scored_paper_blockers(
                skill, test_id, db=supabase_admin,
                expected=len(questions) if skill in short_papers else 40,
            )
            if blockers:
                issues.append(f"{label} còn câu bị khóa khỏi chấm điểm ({blockers[0]})")

    if "writing" in wanted:
        # Either slot takes either task type: two Task 1s or one Task 2 alone is
        # a valid custom exam.
        for label, column in (
            ("Bài Writing thứ nhất", "writing_task1_prompt_id"),
            ("Bài Writing thứ hai", "writing_task2_prompt_id"),
        ):
            prompt_id = exam.get(column)
            if not prompt_id:
                continue
            row = _exam_content_row(
                "writing_prompts", prompt_id, "id,task_type,prompt_text,is_active",
            )
            if not row:
                issues.append(f"{label} không còn tồn tại")
                continue
            if row.get("is_active") is False:
                issues.append(f"{label} đã bị vô hiệu hóa")
            if row.get("task_type") not in MOCK_WRITING_TYPES:
                issues.append(f"{label} không phải đề Task 1 hoặc Task 2")
            if not str(row.get("prompt_text") or "").strip():
                issues.append(f"{label} chưa có nội dung đề")

    for section, column in (("Reading", "reading_minutes"), ("Writing", "writing_minutes")):
        if section.lower() not in wanted:
            continue
        try:
            minutes = int(exam.get(column) or 60)
        except (TypeError, ValueError):
            minutes = 0
        if minutes <= 0:
            issues.append(f"Thời gian {section} phải lớn hơn 0 phút")
    return issues


def _require_exam_content_ready(
    exam: dict,
    *,
    sections: Optional[tuple[str, ...]] = None,
    error_type=ValueError,
) -> None:
    issues = _exam_content_readiness_issues(exam, sections)
    if issues:
        raise error_type("Nội dung kỳ thi chưa sẵn sàng: " + "; ".join(issues) + ".")


class ExamContentNotSealedError(Exception):
    """Raised when exam content preparation cannot be confirmed before saving."""

    MESSAGE_DRAFT = (
        "Chưa lên lịch được vì chưa chuẩn bị xong đề Writing. "
        "Kỳ thi vẫn là bản nháp. Bấm lại sau ít phút."
    )
    MESSAGE_EXISTING = (
        "Chưa lưu được thay đổi vì chưa chuẩn bị xong đề Writing. "
        "Kỳ thi giữ nguyên như trước. Thử lại sau ít phút."
    )

    def __init__(self, *, prior_status: str = "draft") -> None:
        self.prior_status = prior_status
        msg = self.MESSAGE_DRAFT if prior_status == "draft" else self.MESSAGE_EXISTING
        super().__init__(msg)


def _collect_writing_prompt_ids(row: dict) -> list[str]:
    """Return unique non-empty Writing prompt IDs referenced by *row*."""
    seen: list[str] = []
    for col, _table in _SEALED_WRITING_CONTENT_COLS:
        val = row.get(col)
        if not val:
            continue
        s = str(val)
        if s not in seen:
            seen.append(s)
    return seen


def _read_writing_prep_flags(ids: list[str]) -> dict[str, bool]:
    """Read current preparation flags for *ids* in a single query."""
    resp = (
        supabase_admin.table("writing_prompts")
        .select("id, exam_only")
        .in_("id", ids)
        .execute()
    )
    found: dict[str, bool] = {}
    for item in resp.data or []:
        if item.get("id") is not None:
            found[str(item["id"])] = bool(item.get("exam_only"))
    return found


def _update_writing_prep_flags(ids: list[str]) -> set[str]:
    """Mark *ids* prepared in a single update and return confirmed IDs."""
    resp = (
        supabase_admin.table("writing_prompts")
        .update({"exam_only": True})
        .in_("id", ids)
        .execute()
    )
    confirmed: set[str] = set()
    for item in resp.data or []:
        if item.get("id") is not None and item.get("exam_only") is True:
            confirmed.add(str(item["id"]))
    return confirmed


def require_writing_content_prepared(
    row: dict,
    *,
    exam_id: str | None = None,
    prior_status: str = "draft",
) -> None:
    """Ensure every referenced Writing prompt is prepared before publishing/saving.

    Single batched update, verify every ID is confirmed. On any error or partial
    row count, read back ``id, exam_only``; if still missing, retry once (no
    sleep) and read back again if needed. Never classifies errors by message.
    """
    ids = _collect_writing_prompt_ids(row)
    if not ids:
        return

    # Log any ID that was not yet marked before publishing.
    if prior_status != "published":
        try:
            pre_flags = _read_writing_prep_flags(ids)
            for pid in ids:
                if not pre_flags.get(pid, False):
                    logger.warning(
                        "[mock-exam] writing prep missing before publish exam=%s prompt=%s",
                        exam_id or row.get("id"),
                        pid,
                    )
        except Exception:  # noqa: BLE001 — proceed to update & read-back
            logger.warning(
                "[mock-exam] writing prep pre-check failed exam=%s ids=%s",
                exam_id or row.get("id"),
                ids,
            )

    target_set = set(ids)
    try:
        confirmed = _update_writing_prep_flags(ids)
        if target_set.issubset(confirmed):
            return
    except Exception:  # noqa: BLE001 — always read back before deciding
        logger.warning(
            "[mock-exam] writing prep update failed exam=%s ids=%s",
            exam_id or row.get("id"),
            ids,
        )

    # First read-back (covers lost replies and partial updates).
    missing: list[str] = list(ids)
    try:
        flags = _read_writing_prep_flags(ids)
        missing = [pid for pid in ids if not flags.get(pid, False)]
        if not missing:
            return
    except Exception:  # noqa: BLE001 — fall through to single retry
        logger.warning(
            "[mock-exam] writing prep read-back 1 failed exam=%s ids=%s",
            exam_id or row.get("id"),
            ids,
        )

    # Retry exactly once for missing IDs (no sleep).
    try:
        confirmed2 = _update_writing_prep_flags(missing)
        if set(missing).issubset(confirmed2):
            return
    except Exception:  # noqa: BLE001 — final read-back decides
        logger.warning(
            "[mock-exam] writing prep retry failed exam=%s ids=%s",
            exam_id or row.get("id"),
            missing,
        )

    # Final read-back.
    try:
        flags2 = _read_writing_prep_flags(ids)
        if all(flags2.get(pid, False) for pid in ids):
            return
    except Exception:  # noqa: BLE001 — fail closed with 503
        logger.warning(
            "[mock-exam] writing prep read-back 2 failed exam=%s ids=%s",
            exam_id or row.get("id"),
            ids,
        )

    raise ExamContentNotSealedError(prior_status=prior_status)


def _reserve_exam_content(row: dict) -> None:
    """Best-effort legacy seal for Writing prompts on draft create/update."""
    for col, table in _SEALED_WRITING_CONTENT_COLS:
        value = row.get(col)
        if not value:
            continue
        try:
            supabase_admin.table(table).update({"exam_only": True}).eq(
                "id", str(value),
            ).execute()
        except Exception:  # noqa: BLE001
            logger.warning(
                "[mock-exam] could not reserve exam=%s %s=%s in %s",
                row.get("id"), col, value, table,
            )


def _update_mock_with_explanation_approval(
    exam_id: str, patch: dict, actor_id: str,
) -> dict:
    """Apply a mock patch and every requested paper approval atomically."""
    try:
        result = supabase_admin.rpc(
            "fn_update_mock_exam_with_explanation_approval",
            {
                "p_exam_id": str(exam_id),
                "p_patch": patch,
                "p_actor_id": str(actor_id),
            },
        ).execute().data
    except Exception as exc:  # noqa: BLE001 — translate stable RPC markers
        from services.mock_paper_policy import database_policy_error
        if policy_error := database_policy_error(exc):
            raise policy_error from exc
        message = str(exc)
        if "web_explanation_paper_requires_q01_q40" in message:
            raise ValueError(
                "Chỉ bật web explanation khi từng đề có đủ đúng 40 objects từ Q1 đến Q40."
            ) from exc
        if "web_explanation_content_version_unavailable" in message:
            raise ValueError(
                "Các đề trong mock test không có cùng một content version hiện hành."
            ) from exc
        if "web_explanation_serving_blocked:" in message:
            object_id = message.split("web_explanation_serving_blocked:", 1)[1].split()[0]
            raise ValueError(
                f"Đề còn item chưa qua matcher/serving gate: {object_id}"
            ) from exc
        if "mock_exam_not_found" in message:
            raise NotFoundError(f"Mock exam {exam_id} không tồn tại.") from exc
        raise ValueError("Không lưu được mock exam và quyết định duyệt lời giải.") from exc
    if not isinstance(result, dict) or not result.get("id"):
        raise MockExamError("Database không trả lại mock exam đã cập nhật.")
    return result


def _listening_score_modes(test_ids):
    """Batch the answer-key lookup; never infer scoring from question counts."""
    from services import listening_test_grader as grader

    def read_pages(table, columns, field, ids):
        out = []
        for chunk_start in range(0, len(ids), 100):
            chunk = ids[chunk_start:chunk_start + 100]
            offset = 0
            while True:
                rows = (supabase_admin.table(table).select(columns).in_(field, chunk)
                        .order("id").range(offset, offset + 499).execute().data or [])
                out.extend(rows)
                if len(rows) < 500:
                    break
                offset += len(rows)
        return out

    contents = read_pages("listening_content", "id,test_id", "test_id", list(map(str, test_ids)))
    owners = {row["id"]: str(row["test_id"]) for row in contents}
    exercises = read_pages("listening_exercises", "id,content_id,payload", "content_id", list(owners))
    by_test = {str(test_id): [] for test_id in test_ids}
    for row in exercises:
        by_test[owners[row["content_id"]]].append(row)
    return {test_id: grader.grade_attempt([], grader.collect_answer_key(rows))["score_mode"]
            for test_id, rows in by_test.items()}


def _guard_listening_scoring(test_id, error_type=ValueError):
    if test_id and _listening_score_modes([test_id])[str(test_id)] == "self_check_only":
        raise error_type("Đề Listening chỉ tự đối chiếu không dùng cho Mock Test. Hãy chọn đề có câu chấm điểm.")


def _guard_listening_attachment(payload):
    if payload.get("listening_test_id"):
        from services import listening_blackeye as blackeye
        if blackeye.is_blackeye(blackeye.test_identity(
                supabase_admin, payload["listening_test_id"], missing_status=None)):
            blackeye.assignment_seam()
        _guard_listening_scoring(payload["listening_test_id"])


class SpeakingLibraryUnavailableError(RuntimeError):
    """Raised when reading topics/topic_questions fails during Speaking snapshotting."""


_SPEAKING_PART_REQUIREMENTS = {
    "speaking-part1": (1, 3),
    "speaking-part2": (2, 1),
    "speaking-part3": (3, 5),
}


def _escape_ilike_literal(value: str) -> str:
    return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _snapshot_one_speaking_topic(spec: Any, part: int, required: int) -> dict:
    """Resolve one active Speaking topic and snapshot its first ``required`` active questions."""
    topic_id = _topic_entry_id(spec)
    title = _topic_entry_title(spec)
    if not topic_id and not title:
        raise ValueError(f"Thiếu chủ đề Speaking Part {part}.")
    if topic_id:
        try:
            topic_id = str(UUID(topic_id))
        except (ValueError, TypeError, AttributeError):
            raise ValueError(f"topic_id của Speaking Part {part} không hợp lệ.") from None

    try:
        q = supabase_admin.table("topics").select("id, title, part, is_active").eq("part", part).eq("is_active", True)
        if topic_id:
            q = q.eq("id", topic_id)
        else:
            q = q.ilike("title", _escape_ilike_literal(title)).order("id")
        t_rows = (q.limit(1).execute()).data or []
    except Exception as exc:
        logger.error("[mock-exam] speaking topic lookup failed part=%s: %s", part, exc, exc_info=True)
        raise SpeakingLibraryUnavailableError("Không đọc được kho chủ đề Speaking lúc này. Vui lòng thử lại.") from exc

    if not t_rows:
        label = title or topic_id
        raise ValueError(f"Chủ đề Speaking Part {part} ({label}) không tồn tại hoặc đang tắt.")
    topic_row = t_rows[0]
    resolved_id = str(topic_row["id"])
    resolved_title = str(topic_row.get("title") or title).strip()

    try:
        lib_rows = (
            supabase_admin.table("topic_questions")
            .select("id, question_text, question_type, cue_card_bullets, cue_card_reflection, order_num")
            .eq("topic_id", resolved_id)
            .eq("part", part)
            .eq("is_active", True)
            .order("order_num")
            .order("id")
            .execute()
        ).data or []
    except Exception as exc:
        logger.error("[mock-exam] speaking questions lookup failed topic=%s part=%s: %s", resolved_id, part, exc, exc_info=True)
        raise SpeakingLibraryUnavailableError("Không đọc được kho câu hỏi Speaking lúc này. Vui lòng thử lại.") from exc

    non_blank_rows = [r for r in lib_rows if str(r.get("question_text") or "").strip()]
    if len(non_blank_rows) < required:
        raise ValueError(
            f"Chủ đề Part {part} \"{resolved_title}\" chỉ có {len(non_blank_rows)} trên {required} câu hỏi đang bật."
        )

    snapped = []
    for row in non_blank_rows[:required]:
        q_text = str(row.get("question_text") or "").strip()
        snapped.append({
            "id": str(row["id"]),
            "question_text": q_text,
            "question_type": row.get("question_type") or ("cuecard" if part == 2 else ("discussion" if part == 3 else "personal")),
            "cue_card_bullets": row.get("cue_card_bullets"),
            "cue_card_reflection": row.get("cue_card_reflection"),
        })
    return {"topic_id": resolved_id, "title": resolved_title, "questions": snapped}


def snapshot_speaking_topic_set(raw_topic_set: Any) -> dict:
    """Validate and snapshot 3 distinct Part 1 topics (×3), Part 2 (×1), and Part 3 (×5).

    Empty dict passes through unchanged (exam without Speaking paper yet).
    Raises ValueError on missing/duplicate/insufficient topics, and
    SpeakingLibraryUnavailableError (mapped to 503) on any DB read failure.
    """
    if not raw_topic_set:
        return {}
    if not isinstance(raw_topic_set, dict):
        raise ValueError("speaking_topic_set phải là object JSON.")

    raw_p1 = raw_topic_set.get("part1")
    if not isinstance(raw_p1, list) or len(raw_p1) != 3:
        raise ValueError("Cần chọn đúng 3 chủ đề khác nhau cho Speaking Part 1 (mỗi chủ đề 3 câu).")
    p2_raw = raw_topic_set.get("part2")
    if not p2_raw:
        raise ValueError("Cần chọn 1 chủ đề cho Speaking Part 2 (1 câu).")
    p3_raw = raw_topic_set.get("part3")
    if not p3_raw:
        raise ValueError("Cần chọn 1 chủ đề cho Speaking Part 3 (5 câu).")

    p1_snaps = [_snapshot_one_speaking_topic(spec, 1, 3) for spec in raw_p1]
    p1_ids = [s["topic_id"] for s in p1_snaps]
    if len(set(p1_ids)) != 3:
        raise ValueError("Ba chủ đề Speaking Part 1 phải khác nhau.")

    p2_snap = _snapshot_one_speaking_topic(p2_raw, 2, 1)
    p3_snap = _snapshot_one_speaking_topic(p3_raw, 3, 5)

    return {
        "version": 1,
        "part1": p1_snaps,
        "part2": p2_snap,
        "part3": p3_snap,
    }


def _speaking_selection_signature(raw: Any) -> tuple | None:
    """Normalize selected topic ids/titles so unchanged PATCHes never trip the lock."""
    if not raw or not isinstance(raw, dict):
        return None
    def _part_key(entry: Any) -> tuple[str, str]:
        return (_topic_entry_id(entry) or "", _topic_entry_title(entry).lower())
    raw_p1 = raw.get("part1")
    p1_keys = tuple(_part_key(e) for e in raw_p1) if isinstance(raw_p1, list) else ()
    return (p1_keys, _part_key(raw.get("part2")), _part_key(raw.get("part3")))


def _speaking_topic_set_unchanged(existing: Any, incoming: Any) -> bool:
    if existing == incoming:
        return True
    if not isinstance(existing, dict) or not isinstance(incoming, dict):
        return False
    ex_sig = _speaking_selection_signature(existing)
    in_sig = _speaking_selection_signature(incoming)
    if ex_sig is None or in_sig is None:
        return False
    ex_p1, ex_p2, ex_p3 = ex_sig
    in_p1, in_p2, in_p3 = in_sig
    def _same(a: tuple[str, str], b: tuple[str, str]) -> bool:
        if a[0] and b[0]:
            return a[0] == b[0]
        return a == b
    return (
        len(ex_p1) == len(in_p1)
        and all(_same(a, b) for a, b in zip(ex_p1, in_p1))
        and _same(ex_p2, in_p2)
        and _same(ex_p3, in_p3)
    )


def _exam_has_sittings(exam_id: str) -> bool:
    try:
        resp = (
            supabase_admin.table("mock_exam_sittings")
            .select("id")
            .eq("mock_exam_id", str(exam_id))
            .limit(1)
            .execute()
        )
    except Exception as exc:
        logger.error("[mock-exam] sitting lock check failed exam=%s: %s", exam_id, exc, exc_info=True)
        raise SpeakingLibraryUnavailableError("Không kiểm tra được trạng thái lượt thi lúc này. Vui lòng thử lại.") from exc
    return bool(resp.data)


def admin_create_exam(payload: dict, created_by: str) -> dict:
    _guard_listening_attachment(payload)
    row = {k: v for k, v in payload.items()
           if k in _EXAM_WRITABLE and k not in _EXAM_445_FIELDS}
    if not row.get("code") or not row.get("title"):
        raise ValueError("code và title là bắt buộc.")
    if row.get("speaking_topic_set"):
        row["speaking_topic_set"] = snapshot_speaking_topic_set(row["speaking_topic_set"])
    for field in ("reading_is_public", "listening_is_public"):
        if payload.get(field) is not None:
            row[field] = bool(payload[field])
    # A create-only command: never persist this flag or allow it in PATCH.
    if "private_content_copy" in payload:
        row["private_content_copy"] = bool(payload["private_content_copy"])
    try:
        result = supabase_admin.rpc("fn_create_mock_exam_with_paper_policy", {
            "p_payload": row, "p_actor_id": str(created_by),
        }).execute().data
    except Exception as exc:  # noqa: BLE001 — PostgREST exposes SQLSTATE dynamically
        from services.mock_paper_policy import database_policy_error
        if policy_error := database_policy_error(exc):
            raise policy_error from exc
        if _is_unique_violation(exc):
            raise DuplicateExamCodeError("Mã đề đã tồn tại.") from exc
        if "mock_copy_source_not_published:" in str(exc):
            raise ValueError("Đề nguồn không còn được publish. Hãy tải lại kho đề và chọn lại.") from exc
        if "mock_copy_source_package_unsupported:" in str(exc):
            raise ValueError("Bài Listening thuộc chương trình học không dùng làm đề Mock Test. Hãy chọn đề Listening độc lập trong kho.") from exc
        if "web_explanation_paper_requires_q01_q40" in str(exc):
            raise ValueError("Chỉ bật web explanation khi từng đề có đủ đúng 40 objects từ Q1 đến Q40.") from exc
        if "web_explanation_content_version_unavailable" in str(exc):
            raise ValueError("Các đề trong mock test không có cùng một content version hiện hành.") from exc
        if "web_explanation_serving_blocked:" in str(exc):
            raise ValueError("Đề còn item chưa qua matcher/serving gate.") from exc
        raise
    if not isinstance(result, dict) or not result.get("id"):
        from services.mock_paper_policy import unavailable
        raise unavailable("mock_create", "reading", row.get("reading_test_id", ""))
    _reserve_exam_content(result)
    return result


_PAPER_EDIT_FIELDS = (
    "listening_test_id",
    "reading_test_id",
    "writing_task1_prompt_id",
    "writing_task2_prompt_id",
)
_GUARDED_MINUTE_FIELDS = ("reading_minutes", "writing_minutes", "total_minutes")
_ACTIVE_EXAM_SECTIONS = frozenset({"listening", "reading", "writing"})


def _minutes_value(field: str, raw: Any) -> int | None:
    if raw is None:
        return 60 if field in ("reading_minutes", "writing_minutes") else None
    return int(raw)


def _norm_id(raw: Any) -> str:
    return "" if raw is None else str(raw)


def _is_speaking_only_sitting(row: dict) -> bool:
    return row.get("assigned_skills") == ["speaking"]


def _guard_live_exam_edit(exam_id: str, current: dict, upd: dict) -> None:
    """Block risky edits while learners are taking or have worked this exam (mục 968 · D-1247).

    Two levels (Phản biện 12:55 VN 25/12):
    - Level A (paper IDs / skills): blocks when any non-void, non-speaking-only
      sitting is currently taking or has worked the exam (status != 'registered'
      or active_section in listening/reading/writing).
    - Level B (status leaving 'published' or decreasing minutes): blocks when any
      non-speaking-only sitting is lrw_in_progress (even if active_section='done')
      or registered while active_section is listening/reading/writing.

    Queries ``mock_exam_sittings`` ONLY when ``upd`` actually changes a guarded
    field, and filters speaking-only rows in Python because ``assigned_skills``
    may be NULL (PostgREST ``neq`` would silently drop NULL rows).
    """
    paper_changed = any(
        k in upd and _norm_id(upd[k]) != _norm_id(current.get(k))
        for k in _PAPER_EDIT_FIELDS
    ) or (
        "skills" in upd
        and set(upd.get("skills") or ()) != set(current.get("skills") or ())
    )

    leaving_published = (
        "status" in upd
        and current.get("status") == "published"
        and upd["status"] != "published"
    )
    minutes_decreased = False
    for mf in _GUARDED_MINUTE_FIELDS:
        if mf not in upd:
            continue
        cur_m = _minutes_value(mf, current.get(mf))
        new_m = _minutes_value(mf, upd[mf])
        if cur_m is not None and new_m is not None and new_m < cur_m:
            minutes_decreased = True
            break

    live_risk = leaving_published or minutes_decreased
    if not paper_changed and not live_risk:
        return

    try:
        # Void rows are dropped here, not in the query: a sitting voided between
        # two pages would shift the next one and could hide a live learner.
        rows = [
            r for r in _paged(
                lambda: supabase_admin.table("mock_exam_sittings")
                .select("status, assigned_skills")
                .eq("mock_exam_id", str(exam_id))
                .order("id")
            )
            if r.get("status") != "void"
        ]
    except Exception as exc:  # noqa: BLE001
        logger.exception("[mock-exam] live edit sitting count failed exam=%s", exam_id)
        raise LiveEditCheckUnavailableError(
            "Chưa kiểm được kỳ có người đang thi không. Thử lại."
        ) from exc

    active_section = (current.get("active_section") or "not_started")
    in_section = active_section in _ACTIVE_EXAM_SECTIONS
    non_speaking = [r for r in rows if not _is_speaking_only_sitting(r)]

    live_count = sum(
        1
        for r in non_speaking
        if r.get("status") == "lrw_in_progress"
        or (r.get("status") == "registered" and in_section)
    )
    worked_count = sum(
        1
        for r in non_speaking
        if r.get("status") != "registered"
        or (r.get("status") == "registered" and in_section)
    )

    if paper_changed and worked_count > 0:
        raise SittingConflictError(
            f"Kỳ này đã có {worked_count} em làm bài nên không đổi đề được. Hãy tạo kỳ mới."
        )
    if live_risk and live_count > 0:
        raise SittingConflictError(
            f"Kỳ này còn {live_count} em đang thi. Thu bài hoặc huỷ lượt của các em trước, rồi mới đổi được."
        )


def admin_update_exam(exam_id: str, patch: dict, actor_id: str | None = None) -> dict:
    _guard_listening_attachment(patch)
    upd = {k: v for k, v in patch.items() if k in _EXAM_WRITABLE}
    if not upd:
        raise ValueError("Không có trường hợp lệ để cập nhật.")
    if "speaking_topic_set" in upd:
        current = get_published_exam_by_id(exam_id)
        if not current:
            raise NotFoundError(f"Mock exam {exam_id} không tồn tại.")
        if _speaking_topic_set_unchanged(current.get("speaking_topic_set"), upd["speaking_topic_set"]):
            upd.pop("speaking_topic_set", None)
            if not upd:
                return current
        else:
            if _exam_has_sittings(exam_id):
                raise ValueError("Đề đã có người thi, không thể đổi đề Speaking.")
            if upd["speaking_topic_set"]:
                upd["speaking_topic_set"] = snapshot_speaking_topic_set(upd["speaking_topic_set"])
    current: Optional[dict] = None
    readiness_fields = {
        "status", "listening_test_id", "reading_test_id",
        "writing_task1_prompt_id", "writing_task2_prompt_id",
        "reading_minutes", "writing_minutes", "total_minutes", "skills",
    }
    prep_checked = False
    prep_trigger_fields = {
        "status", "writing_task1_prompt_id", "writing_task2_prompt_id",
    }
    if readiness_fields.intersection(upd):
        current = get_published_exam_by_id(exam_id)
        if not current:
            raise NotFoundError(f"Mock exam {exam_id} không tồn tại.")
        # Guard BEFORE readiness/fn_set_exam_mode/any write so mixed patches fail atomically.
        _guard_live_exam_edit(exam_id, current, upd)
        candidate = {**current, **upd}
        if candidate.get("status") == "published":
            # Validate before fn_set_exam_mode: that RPC commits independently.
            # A mixed patch must not report a readiness error after the mode has
            # already changed underneath every existing sitting contract.
            if "status" in upd:
                _require_exam_content_ready(candidate)
            else:
                affected_sections = []
                if "listening_test_id" in upd:
                    affected_sections.append("listening")
                if {"reading_test_id", "reading_minutes"}.intersection(upd):
                    affected_sections.append("reading")
                if {
                    "writing_task1_prompt_id", "writing_task2_prompt_id",
                    "writing_minutes",
                }.intersection(upd):
                    affected_sections.append("writing")
                if affected_sections:
                    _require_exam_content_ready(
                        candidate, sections=tuple(affected_sections),
                    )
            if prep_trigger_fields.intersection(upd):
                require_writing_content_prepared(
                    candidate,
                    exam_id=str(exam_id),
                    prior_status=str(current.get("status") or "draft"),
                )
                prep_checked = True
    if "exam_mode" in upd:
        # MODE IS NOT A SETTING, IT IS THE CONTRACT A SITTING IS READ UNDER.
        #
        # Nothing stores the mode on the sitting: _sitting_sections() resolves
        # it from the exam on EVERY read. So flipping a sequential exam that has
        # live sittings to retake makes those rows resolve to an EMPTY skill set
        # (they carry no assigned_skills) — the runner shows an empty retake
        # menu, the reaper skips them because they are not assignments, and the
        # papers can never be collected or finalised. The reverse direction is
        # just as bad: retake sittings suddenly owe the exam's full configured
        # sequence, including sections their student was never assigned.
        #
        # PR #851 closed one write path (advance) against a mid-request mode
        # flip; that guarded the transition, not the invariant underneath it
        # (Codex adversarial review, 2026-07-26).
        current = get_published_exam_by_id(exam_id)
        if not current:
            raise NotFoundError(f"Mock exam {exam_id} không tồn tại.")
        # Compare under one naming: a stored legacy name and the same mode
        # sent under its new name are not a change.
        if (mock_exam_modes.normalize(current.get("exam_mode") or "sequential")
                != mock_exam_modes.normalize(upd["exam_mode"])):
            # ONE STATEMENT (mig 169), not read-then-write. Checking for
            # dependents and then PATCHing were two PostgREST requests, and a
            # sitting inserted between them is read under the WRONG mode — the
            # exact failure this guard exists to prevent (Codex review, PR
            # #859). The RPC evaluates the same NOT EXISTS conditions in the
            # statement that performs the write.
            try:
                changed = supabase_admin.rpc("fn_set_exam_mode", {
                    "p_exam_id": str(exam_id),
                    # Legacy name until migration 446 widens fn_set_exam_mode.
                    "p_mode":    mock_exam_modes.legacy_name(upd["exam_mode"]),
                }).execute().data
            except Exception as exc:  # noqa: BLE001
                # FAIL CLOSED. Not knowing whether the exam is free is not the
                # same as knowing it is: guessing "free" is how a live classroom
                # loses its papers.
                logger.exception("[mock-exam] mode change failed exam=%s", exam_id)
                raise ValueError(
                    "Không đổi được chế độ lúc này — thử lại sau giây lát."
                ) from exc
            if not changed:
                raise ValueError(
                    "Không đổi được chế độ của đề đã có lượt thi hoặc bài được "
                    "gán. Tạo đề mới, hoặc huỷ hết lượt thi và gỡ hết phần gán "
                    "trước khi đổi."
                )
            upd.pop("exam_mode")     # already written, atomically
            if not upd:
                return changed
        else:
            upd.pop("exam_mode")     # a no-op write, not a mode change
            if not upd:
                return current       # nothing left to write
    explanation_fields = {
        "web_explanation_mode", "web_explanation_content_version",
        "listening_test_id", "reading_test_id",
    }
    if actor_id and explanation_fields.intersection(upd):
        row = _update_mock_with_explanation_approval(exam_id, upd, actor_id)
        if not prep_checked and prep_trigger_fields.intersection(upd):
            _reserve_exam_content(row)
        return row
    resp = supabase_admin.table("mock_exams").update(upd).eq(
        "id", str(exam_id),
    ).execute()
    if not resp.data:
        raise NotFoundError(f"Mock exam {exam_id} không tồn tại.")
    # Swapping a test INTO an exam reserves it too. The old one keeps its flag:
    # it was an exam paper once, and students who sat it can still review it.
    if not prep_checked and prep_trigger_fields.intersection(upd):
        _reserve_exam_content(resp.data[0])
    return resp.data[0]


def admin_list_sittings(exam_id: str) -> list[dict]:
    resp = supabase_admin.table("mock_exam_sittings").select("*").eq(
        "mock_exam_id", str(exam_id),
    ).order("created_at", desc=True).execute()
    return resp.data or []


_LR_ATTEMPT_TABLES = ("reading_test_attempts", "listening_test_attempts")


def _abandon_in_progress_attempts_for_sitting(sitting_id: str) -> None:
    """Close any in-progress L/R attempts linked to a voided sitting.

    Filters by `sitting_id` (not the sitting's `*_attempt_id` pointer) so an
    attempt created before attach landed is closed too. Never touches submitted
    rows; failures are logged so the 60s reaper closes leftovers.
    """
    sid = str(sitting_id)
    for table in _LR_ATTEMPT_TABLES:
        try:
            supabase_admin.table(table).update({
                "status": "abandoned",
            }).eq("sitting_id", sid).eq("status", "in_progress").execute()
        except Exception:  # noqa: BLE001 — sitting is already void; reaper closes leftovers
            logger.exception(
                "[mock-exam] void: attempt abandon failed table=%s sitting=%s",
                table, sid,
            )


def void_sitting(sitting_id: str, admin_id: str, reason: str = "") -> dict:
    """Admin voids a sitting (tech failure / retake). Keeps the row for audit.

    A RELEASED sitting cannot be voided. It is a published result the student
    can already see; voiding would erase it and leave a `void` row whose seal
    was lifted at release, i.e. a cancelled sitting still exposing scores.
    The invigilator console hides the control for released rows, but the rule
    belongs here — the UI is not the guard (Codex review, PR #840).
    """
    sitting = get_sitting(sitting_id)
    if not sitting:
        raise NotFoundError(f"Sitting {sitting_id} không tồn tại.")
    if sitting.get("status") == "released":
        raise SittingConflictError(
            "Không huỷ được lượt thi đã công bố kết quả."
        )
    # ONE statement (mig 168). This used to read `integrity`, add the two audit
    # fields in Python, and write the whole document back — so an integrity
    # report committing between the read and the write had its counters erased,
    # breaking from the other side the monotonic guarantee mig 163 makes
    # (Codex review, PR #849). `integrity || {...}` keeps every key this path
    # does not touch.
    #
    # The sitting stays SEALED: a voided (cancelled) exam never publishes
    # results, and unsealing here would expose scores / reviews / answer keys
    # for the linked attempts without going through the release workflow. Only
    # release_results ever lifts the seal.
    voided = supabase_admin.rpc("fn_void_sitting", {
        "p_sitting_id": str(sitting_id),
        "p_admin_id":   str(admin_id),
        "p_reason":     reason,
    }).execute().data
    if not voided:
        # The RPC's own status guard refused. That happens when a release
        # committed between the read above and this call, so the row is now
        # `released`. Fabricating a void response here logged success and
        # answered the admin 200 while the persisted row said the opposite
        # (Codex review, PR #849). Report the state that actually holds.
        fresh = get_sitting(sitting_id) or {}
        raise SittingConflictError(
            "Không huỷ được lượt thi — trạng thái hiện tại là "
            f"{fresh.get('status') or 'không rõ'}. Tải lại trang để xem trạng thái mới nhất."
        )
    # Cancel the linked review too. Leaving it 'reviewed' let a stale review page
    # still call release_results(), which flips the sitting back to 'released'
    # with sealed=False — publishing an exam that was explicitly cancelled.
    # release_results now refuses a voided sitting as well; this is the other
    # half, so the two records cannot disagree (Codex review, PR #840).
    try:
        supabase_admin.table("mock_exam_reviews").update({
            "status": "void",
        }).eq("sitting_id", str(sitting_id)).not_.in_(
            "status", ["released", "void"],
        ).execute()
    except Exception:  # noqa: BLE001 — the sitting is already void; log and move on
        logger.exception("[mock-exam] void: review cancel failed sitting=%s", sitting_id)
    # 1129 / D-1464: fn_void_sitting only flips the sitting row, leaving any
    # in_progress L/R attempt blocking the shared paper policy as
    # `ambiguous_orphan` for up to 24h. Close them AFTER void succeeds so a
    # refused void never disrupts an active student.
    _abandon_in_progress_attempts_for_sitting(sitting_id)
    logger.info("[mock-exam] sitting=%s VOIDED by admin=%s", sitting_id, admin_id)
    return voided


# ── MOCKLRONLY-0104: Writing not applicable (per-sitting, admin-recorded) ──

_WRITING_NA_STATUSES = ("lrw_in_progress", "lrw_submitted")


def _sitting_has_writing_text(sitting: dict) -> bool:
    ws = sitting.get("writing_submission") or {}
    if not isinstance(ws, dict):
        return bool(ws)
    return any(
        str((ws.get(t) or {}).get("text") or "").strip() for t in ("task1", "task2")
    )


def writing_na_ineligibility(
    sitting: dict, exam: Optional[dict], attempt_status: Optional[dict] = None,
) -> Optional[str]:
    """Why this sitting may NOT be marked "Writing not applicable" — None when
    it may. Pure, so the route and the roster apply ONE rule (FR-002/FR-004).

    ADVISORY ONLY: it drives the roster's `writing_na_eligible` flag. The write
    path never relies on it — fn_mark_sitting_writing_not_applicable (mig 510)
    re-decides under row locks, and the two are kept in step by the parity tests.

    `attempt_status` maps "listening"/"reading" to the linked attempt's status
    (None / missing = no readable attempt); passing None skips the attempt rule.
    """
    if not exam:
        return "Không tìm thấy đề thi của lượt này."
    if is_retake(exam):
        return "Đề test lại giữ nguyên kỹ năng được gán."
    if exam.get("is_open"):
        return "Phòng thi vẫn đang mở."
    if exam.get("writing_started_at"):
        return "Phần Writing của kỳ thi đã được mở."
    if sitting.get("status") not in _WRITING_NA_STATUSES:
        return "Trạng thái lượt thi không cho phép chốt."
    if (sitting.get("writing_submitted_at") or sitting.get("essay_task1_id")
            or sitting.get("essay_task2_id") or _sitting_has_writing_text(sitting)):
        return "Lượt thi đã có bài Writing."
    configured = [s for s in ("listening", "reading") if s in _configured_sections(exam)]
    if not configured:
        return "Đề thi không có phần Listening hoặc Reading nào được cấu hình."
    for sec in configured:
        if not sitting.get(_SUBMITTED_COL[sec]):
            return f"Phần {sec} chưa được nộp."
        if attempt_status is not None and attempt_status.get(sec) != "submitted":
            return f"Bài {sec} chưa có lượt làm đã nộp."
    return None


_WRITING_NA_SPEAKING_REFUSAL = (
    "Bài thi này có phần Speaking nên không thể chốt Writing không áp dụng "
    "(chỉ dùng cho lượt thi Listening/Reading).")


def writing_na_speaking_refusal(exam: Optional[dict]) -> Optional[str]:
    """Server-side scope guard for the 0104 action: it is for L/R-only sittings,
    so an exam that configures Speaking is refused BEFORE any mark is written
    (a marked sitting waiting on Speaking has no review and no way to unmark it
    in the UI). Kept outside writing_na_ineligibility, which mirrors the SQL
    function one-to-one; the roster applies the same rule for its eligibility
    flag so the button and the route agree."""
    if exam and exam.get("speaking_topic_set"):
        return _WRITING_NA_SPEAKING_REFUSAL
    return None


_WRITING_NA_REFUSALS = {
    "reason_required": "Cần ghi lý do.",
    "exam_missing": "Không tìm thấy đề thi của lượt này.",
    "self_paced": "Đề test lại giữ nguyên kỹ năng được gán.",
    "room_open": "Phòng thi vẫn đang mở.",
    "writing_started": "Phần Writing của kỳ thi đã được mở.",
    "bad_status": "Trạng thái lượt thi không cho phép chốt.",
    "has_writing": "Lượt thi đã có bài Writing.",
    "no_lr_configured": "Đề thi không có phần Listening hoặc Reading nào được cấu hình.",
    "listening_not_submitted": "Phần listening chưa được nộp.",
    "reading_not_submitted": "Phần reading chưa được nộp.",
    "listening_attempt_not_submitted": "Bài listening chưa có lượt làm đã nộp.",
    "reading_attempt_not_submitted": "Bài reading chưa có lượt làm đã nộp.",
}


def mark_writing_not_applicable(sitting_id: str, admin_id: str, reason: str) -> dict:
    """Record, on ONE eligible sequential sitting, that Writing does not apply,
    then reconcile it so its review is queued (MOCKLRONLY-0104).

    Eligibility and the write happen in ONE database transaction
    (fn_mark_sitting_writing_not_applicable, mig 510), under row locks on the
    sitting and its exam. So a mark that any other request can see is always a
    verified one: this function never writes first and checks afterwards, and
    there is nothing to undo. First decision wins: actor, server time and reason
    are written once and preserved by every retry. A retry (already marked)
    skips straight to the idempotent reconcile, which recovers an interrupted
    all_submitted/review step. Never releases anything.
    """
    reason = (reason or "").strip()
    if not reason:
        raise ValueError("Cần ghi lý do.")
    try:
        sitting_id = str(UUID(str(sitting_id)))
    except ValueError:
        # A non-UUID path value is never echoed and never reaches the database.
        raise NotFoundError("Sitting không tồn tại.") from None
    _pre = get_sitting(sitting_id)
    if _pre:
        _why = writing_na_speaking_refusal(
            get_published_exam_by_id(_pre.get("mock_exam_id")) if _pre.get("mock_exam_id") else None)
        if _why:
            raise SittingConflictError(_why)
    result = supabase_admin.rpc("fn_mark_sitting_writing_not_applicable", {
        "p_sitting_id": str(sitting_id),
        "p_admin_id":   str(admin_id),
        "p_reason":     reason,
    }).execute().data
    if isinstance(result, list):
        result = result[0] if result else None
    outcome = (result or {}).get("outcome")
    if outcome == "not_found":
        raise NotFoundError(f"Sitting {sitting_id} không tồn tại.")
    if outcome == "refused":
        code = (result or {}).get("reason")
        raise SittingConflictError(
            _WRITING_NA_REFUSALS.get(code, "Không đủ điều kiện để chốt lượt thi này."))
    if outcome not in ("marked", "already_marked"):
        # An unknown answer is never treated as success: nothing is reconciled.
        raise MockExamError("Không xác nhận được kết quả chốt Writing không áp dụng.")
    already = outcome == "already_marked"
    if not already:
        logger.info("[mock-exam] sitting=%s writing_not_applicable by admin=%s",
                    sitting_id, admin_id)

    final = _reconcile_terminal(sitting_id) or (get_sitting(sitting_id) or {})
    from services import mock_review_workflow  # local import avoids cycle
    review = mock_review_workflow.get_review_for_sitting(sitting_id) or {}
    current = get_sitting(sitting_id) or final
    return {
        "sitting_id": str(sitting_id),
        "status": current.get("status"),
        "writing_not_applicable": True,
        "writing_not_applicable_at": current.get("writing_not_applicable_at"),
        "review_id": review.get("id"),
        "already_marked": already,
    }


def set_sitting_retest(
    sitting_id: str, admin_id: str, needs_retest: bool, reason: str = "",
) -> dict:
    """Admin's EARLY (pre-grading) 'this student will retake' toggle (mig 153).
    Set from the roster off the auto-graded L/R results so the Writing
    bulk-grade can skip a retaker before spending grading budget. Idempotent —
    just writes the boolean + a light audit stamp; clearing it (needs_retest=
    False) wipes the stamp."""
    sitting = get_sitting(sitting_id)
    if not sitting:
        raise NotFoundError(f"Sitting {sitting_id} không tồn tại.")
    update = {
        "needs_retest":        bool(needs_retest),
        "needs_retest_at":     _now_iso() if needs_retest else None,
        "needs_retest_by":     str(admin_id) if needs_retest else None,
        "needs_retest_reason": (reason or None) if needs_retest else None,
    }
    resp = supabase_admin.table("mock_exam_sittings").update(update).eq(
        "id", str(sitting_id),
    ).execute()
    logger.info("[mock-exam] sitting=%s needs_retest=%s by admin=%s",
                sitting_id, bool(needs_retest), admin_id)
    return resp.data[0] if resp.data else {**sitting, **update}


# ── Admin: open/close + section advance + exclusivity ──────────────────


def set_open(exam_id: str, is_open: bool, admin_id: str) -> dict:
    """Admin live toggle — open the exam so students can start, or close it.

    OPENING a finished exam is refused. The final advance now closes the room
    and three separate gates reject a student entering a `done` exam — but this
    toggle wrote `is_open` unconditionally, so an admin could press "Mở kỳ", be
    told it worked, and have `is_open=true` persisted while every student was
    still turned away. An admin console that reports a state the system does not
    honour is worse than one that refuses (Codex review, PR #858).

    CLOSING stays allowed from any state: it is the safe direction and must
    never be blocked.
    """
    if is_open:
        exam = get_published_exam_by_id(exam_id)
        if not exam:
            raise NotFoundError(f"Mock exam {exam_id} không tồn tại.")
        if exam.get("status") != "published":
            raise SittingConflictError(
                "Đề chưa được publish — chưa thể mở kỳ thi cho học viên."
            )
        if (exam.get("active_section") or "not_started") == "done":
            raise SittingConflictError(
                "Kỳ thi đã kết thúc — không mở lại được. Tạo đề mới nếu cần thi lại."
            )
        active_section = exam.get("active_section") or "not_started"
        readiness_sections = (
            (active_section,) if active_section in _LRW_ORDER else None
        )
        try:
            _require_exam_content_ready(exam, sections=readiness_sections)
        except ValueError as exc:
            raise SittingConflictError(str(exc)) from exc
    query = supabase_admin.table("mock_exams").update({
        "is_open": bool(is_open),
    }).eq("id", str(exam_id))
    if is_open:
        # Repeat the pre-check at the write: a final advance or unpublish may
        # have committed meanwhile. active_section is NOT NULL (migration 151).
        query = query.eq("status", "published").neq("active_section", "done")
    resp = query.execute()
    if not resp.data:
        if is_open:
            raise SittingConflictError(
                "Kỳ thi vừa kết thúc hoặc không còn được publish — tải lại trang."
            )
        raise NotFoundError(f"Mock exam {exam_id} không tồn tại.")
    logger.info("[mock-exam] exam=%s is_open=%s by admin=%s", exam_id, is_open, admin_id)
    return resp.data[0]


def _read_with_one_retry(read_fn, *, label: str):
    """Run the read phase of L/R grading; retry once immediately on read error.

    ``InvalidMarkingSnapshotError`` (read succeeded, snapshot missing/malformed)
    is deterministic and propagates straight to the blank-grade path without
    retrying (1171 / D-1529).
    """
    from services.mock_paper_policy import InvalidMarkingSnapshotError
    try:
        return read_fn()
    except InvalidMarkingSnapshotError:
        raise
    except Exception:  # noqa: BLE001 — transient DB read glitch; retry once immediately
        logger.warning("[mock-exam] force-collect: read failed (%s) — retrying once", label)
        return read_fn()


def _grade_and_finalize_listening(attempt_id: str) -> None:
    """Straggler grading: mirrors routers/listening.py's submit endpoint, but
    driven server-side (no live client) from whatever answers are already
    persisted on the attempt row.

    Split into a read phase (retried once immediately; if still failing, raises
    without writing so the caller releases the stamp / retries later) and a
    pure compute phase (any grading error, malformed/empty snapshot, or empty
    live key leaves the attempt `submitted` with blank score fields and logs
    ``lr_grade_blank=1`` so the class can proceed)."""
    from services import listening_test_grader as grader
    from services import mock_correction_service
    from services.mock_paper_policy import (
        InvalidMarkingSnapshotError,
        build_frozen_answer_key,
        load_marking_snapshot,
    )

    attempt_res = supabase_admin.table("listening_test_attempts").select(
        "*",
    ).eq("id", attempt_id).limit(1).execute()
    if not attempt_res.data:
        return
    attempt = attempt_res.data[0]
    if attempt.get("status") == "submitted":
        return  # already graded — the client's own submit beat the sweep

    def _read_listening_inputs():
        snapshot = load_marking_snapshot(supabase_admin, "listening", attempt)
        if snapshot is not None:
            return snapshot, None, None
        test_id = attempt["test_id"]
        section_ids = [r["id"] for r in (
            supabase_admin.table("listening_content").select("id")
            .eq("test_id", test_id).execute().data or []
        )]
        ex_rows = (
            supabase_admin.table("listening_exercises").select("payload")
            .in_("content_id", section_ids).execute().data
            if section_ids else []
        )
        override_rows = mock_correction_service._current_explanation_rows(
            "listening", test_id, db=supabase_admin, tolerate_unavailable=False,
        )
        return None, (ex_rows or []), override_rows

    snapshot = None
    ex_rows = None
    override_rows = None
    snapshot_invalid = False
    try:
        snapshot, ex_rows, override_rows = _read_with_one_retry(
            _read_listening_inputs,
            label=f"listening attempt={attempt_id}",
        )
    except InvalidMarkingSnapshotError:
        logger.exception(
            "[mock-exam] force-collect: invalid marking snapshot listening attempt=%s lr_grade_blank=1",
            attempt_id,
        )
        snapshot_invalid = True

    update: dict = {"status": "submitted", "submitted_at": _now_iso()}
    if not snapshot_invalid:
        try:
            if snapshot is not None:
                answer_key = build_frozen_answer_key("listening", attempt, snapshot)
            else:
                answer_key = grader.collect_answer_key(ex_rows or [])
                if not answer_key:
                    raise ValueError("empty answer key for listening test")
                answer_key = mock_correction_service.apply_scoring_overrides(
                    "listening", attempt["test_id"], answer_key, frozen_rows=override_rows,
                )
            new_forms = bool(settings.LISTENING_ANSWER_NUMBER_FORMS_ENABLED)
            result = grader.grade_attempt(
                attempt.get("answers") or [], answer_key,
                number_forms=new_forms,
                answer_forms=new_forms and grader.answer_forms_allowed(attempt))
            drop_band_in_raw_exam(attempt, "listening", result)
            update.update({
                "score":           result["score"],
                "grading_details": result["per_question"],
                "trap_analytics":  result["trap_analytics"],
                "band_estimate":   result["band_estimate"],
            })
        except Exception:  # noqa: BLE001 — collection must not get stuck on a grading bug
            logger.exception(
                "[mock-exam] force-collect: grading failed listening attempt=%s lr_grade_blank=1",
                attempt_id,
            )
    supabase_admin.table("listening_test_attempts").update(update).eq(
        "id", attempt_id,
    ).neq("status", "submitted").execute()


def _grade_and_finalize_reading(attempt_id: str) -> None:
    """Straggler grading for Reading — mirrors routers/reading_student.py's
    submit endpoint (grading from the persisted `reading_attempt_answers`
    autosave rows, since there is no live request body to fall back on).
    Same read-retry + blank-on-compute-error guarantee as Listening."""
    from services import reading_test_grader as grader
    from services import mock_correction_service
    from services.mock_paper_policy import (
        InvalidMarkingSnapshotError,
        build_frozen_answer_key,
        load_marking_snapshot,
    )

    attempt_res = supabase_admin.table("reading_test_attempts").select(
        "*",
    ).eq("id", attempt_id).limit(1).execute()
    if not attempt_res.data:
        return
    attempt = attempt_res.data[0]
    if attempt.get("status") == "submitted":
        return

    def _read_reading_inputs():
        snapshot = load_marking_snapshot(supabase_admin, "reading", attempt)
        module = snapshot["paper_row"].get("module") if snapshot is not None else None
        passage_order_by_id = None
        q_rows = None
        override_rows = None
        if snapshot is None:
            test_uuid = attempt["test_id"]
            test_res = supabase_admin.table("reading_tests").select(
                "id, module",
            ).eq("id", test_uuid).limit(1).execute()
            module = test_res.data[0].get("module") if test_res.data else None
            passages = (
                supabase_admin.table("reading_passages").select("id, passage_order")
                .eq("test_id", test_uuid).eq("library", "l3_test").execute().data or []
            )
            passage_order_by_id = {p["id"]: p.get("passage_order") for p in passages}
            q_rows = (
                supabase_admin.table("reading_questions")
                .select("q_num,question_type,prompt,payload,answer,skill_tag,explanation,passage_id")
                .in_("passage_id", list(passage_order_by_id.keys())).execute().data
                if passage_order_by_id else []
            )
            override_rows = mock_correction_service._current_explanation_rows(
                "reading", test_uuid, db=supabase_admin, tolerate_unavailable=False,
            )
        persisted = (
            supabase_admin.table("reading_attempt_answers")
            .select("q_num,user_answer").eq("attempt_id", attempt_id).execute().data or []
        )
        return snapshot, module, passage_order_by_id, (q_rows or []), override_rows, persisted

    snapshot = None
    module = None
    passage_order_by_id = None
    q_rows = None
    override_rows = None
    persisted = None
    snapshot_invalid = False
    try:
        (
            snapshot,
            module,
            passage_order_by_id,
            q_rows,
            override_rows,
            persisted,
        ) = _read_with_one_retry(
            _read_reading_inputs,
            label=f"reading attempt={attempt_id}",
        )
    except InvalidMarkingSnapshotError:
        logger.exception(
            "[mock-exam] force-collect: invalid marking snapshot reading attempt=%s lr_grade_blank=1",
            attempt_id,
        )
        snapshot_invalid = True

    update: dict = {"status": "submitted", "submitted_at": _now_iso()}
    if not snapshot_invalid:
        try:
            if snapshot is not None:
                answer_key = build_frozen_answer_key("reading", attempt, snapshot)
            else:
                answer_key = grader.collect_answer_key(q_rows or [], passage_order_by_id or {})
                if not answer_key:
                    raise ValueError("empty answer key for reading test")
                answer_key = mock_correction_service.apply_scoring_overrides(
                    "reading", attempt["test_id"], answer_key, frozen_rows=override_rows,
                )
            answers_by_qnum: dict[int, str] = {}
            for row in (persisted or []):
                try:
                    qn = int(row["q_num"])
                except (KeyError, TypeError, ValueError):
                    continue
                answers_by_qnum[qn] = row.get("user_answer") or ""
            user_answers = [
                {"q_num": qn, "user_answer": ua}
                for qn, ua in sorted(answers_by_qnum.items())
            ]
            result = grader.grade_attempt(user_answers, answer_key, module=module or "academic")
            drop_band_in_raw_exam(attempt, "reading", result)
            update.update({
                "answers":         user_answers,
                "score":           result["score"],
                "grading_details": result["per_question"],
                "skill_breakdown": result["skill_breakdown"],
                "band_estimate":   result["band_estimate"],
            })
        except Exception:  # noqa: BLE001
            logger.exception(
                "[mock-exam] force-collect: grading failed reading attempt=%s lr_grade_blank=1",
                attempt_id,
            )
    supabase_admin.table("reading_test_attempts").update(update).eq(
        "id", attempt_id,
    ).neq("status", "submitted").execute()


def _unlinked_active_attempts_by_sitting(
    sittings: list[dict], section: str, exam: dict,
) -> dict[str, list[str]]:
    """Read missed attachments once for a section sweep, keyed by sitting ID.

    A learner who never opened a section legitimately has no attempt and is
    collected as a blank paper.  That is different from an in-progress attempt
    for this exact learner + configured test whose ``sitting_id`` is still
    NULL: the latter is evidence that the client attach handshake was skipped.
    The sweep must fail closed on that evidence instead of stamping the sitting
    submitted and orphaning saved answers behind a terminal review.

    This is detection only. Binding two rows is a cross-table mutation and is
    left to the normal attach path before collection (or an audited repair).
    Paging and filtering by the current learner set avoids one serialized
    PostgREST request for every legitimately blank paper in a large class.
    """
    binding = _SECTION_ATTEMPT.get(section)
    if not binding or not sittings:
        return {}
    link_col, domain_table, exam_test_col = binding
    expected_test = exam.get(exam_test_col)
    if not expected_test:
        return {}
    # Scope the candidate to this section window.  A learner may have an old
    # standalone in-progress attempt for the same reusable test; that historical
    # row is not proof that the current mock attach failed and must not prevent a
    # genuinely blank paper from being collected.
    by_user: dict[str, list[tuple[str, datetime]]] = {}
    for sitting in sittings:
        if sitting.get(link_col) or section not in _sitting_sections(sitting, exam):
            continue
        retake = is_retake(exam)
        anchor = sitting if retake else exam
        raw_start = anchor.get(f"{section}_started_at")
        started = _parse_ts(raw_start)
        if started is None and retake and raw_start is None:
            # A retake may expire before this learner ever opens an assigned
            # section. Its null section clock is normal, and the reaper must
            # still free the live seat. Sitting creation is the earliest point
            # a mock domain attempt could belong to this sitting, so use that
            # persisted boundary only after the assignment window has closed.
            window_until = _parse_ts(sitting.get("retake_open_until"))
            if window_until is not None and _now() > window_until:
                started = _parse_ts(sitting.get("created_at"))
        if started is None:
            raise MockExamError(
                f"Thiếu mốc thời gian hợp lệ cho phần {section} của sitting "
                f"{sitting['id']} — chưa thể xác nhận bài trắng."
            )
        by_user.setdefault(str(sitting["user_id"]), []).append(
            (str(sitting["id"]), started),
        )
    if not by_user:
        return {}

    earliest = min(started for pairs in by_user.values() for _, started in pairs)
    found: dict[str, list[str]] = {}
    page_size = 500
    user_ids = list(by_user)
    for start in range(0, len(user_ids), _ID_CHUNK):
        chunk = user_ids[start:start + _ID_CHUNK]
        offset = 0
        while True:
            rows = (
                supabase_admin.table(domain_table)
                .select("id,user_id,started_at")
                .in_("user_id", chunk)
                .eq("test_id", str(expected_test))
                .eq("status", "in_progress")
                .is_("sitting_id", "null")
                .gte("started_at", earliest.isoformat())
                .order("started_at", desc=True)
                .range(offset, offset + page_size - 1)
                .execute().data or []
            )
            for row in rows:
                attempt_id = row.get("id")
                started = _parse_ts(row.get("started_at"))
                if not attempt_id or started is None:
                    continue
                for sitting_id, section_started in by_user.get(str(row.get("user_id")), []):
                    if started >= section_started:
                        found.setdefault(sitting_id, []).append(str(attempt_id))
            if len(rows) < page_size:
                break
            offset += page_size
    return found


def _unlinked_active_attempt_ids(sitting: dict, section: str, exam: dict) -> list[str]:
    """Standalone/reaper lookup; the class sweep passes a batch result instead."""
    return _unlinked_active_attempts_by_sitting(
        [sitting], section, exam,
    ).get(str(sitting["id"]), [])


def _force_collect_section(exam_id: str, section: str, *, strict: bool = False) -> int:
    """Straggler safety net: sweep up every paper for `section` as-is.

    Every non-terminal sitting that hasn't submitted this section yet (e.g. a
    disconnected student) is best-effort collected — mirrors a real proctor
    taking in papers when time's up, regardless of whether the student
    finished.

    Returns the number of sittings swept, so the caller can tell the admin what
    it actually did rather than just "ok".

    `strict` decides what a LOOKUP failure means. Best-effort is right for the
    advance safety net (a stumble there must not block the class from moving
    on), but wrong for the explicit "Thu bài" action: returning 0 there told the
    admin "Đã thu bài … 0 bài" — a success message — while every student was
    still working (Codex review, PR #843).
    """
    col = _SUBMITTED_COL.get(section)
    if not col:
        return 0
    try:
        rows = supabase_admin.table("mock_exam_sittings").select("*").eq(
            "mock_exam_id", str(exam_id),
        ).is_(col, "null").not_.in_(
            "status", ["released", "void"],
        ).execute()
    except Exception as exc:  # noqa: BLE001
        logger.exception("[mock-exam] force-collect lookup failed exam=%s section=%s", exam_id, section)
        if strict:
            raise MockExamError(
                "Không đọc được danh sách bài chưa nộp — CHƯA thu được bài nào. "
                "Thử lại sau giây lát."
            ) from exc
        return 0

    # ONE exam lookup and one paged candidate read for the whole sweep.
    exam = get_published_exam_by_id(str(exam_id)) or {}
    try:
        unlinked = _unlinked_active_attempts_by_sitting(
            rows.data or [], section, exam,
        )
    except Exception as exc:  # noqa: BLE001
        logger.exception("[mock-exam] orphan preflight failed exam=%s section=%s", exam_id, section)
        if strict:
            raise MockExamError(
                "Không kiểm tra được bài làm chưa gắn với kỳ thi — chưa thu bài. "
                "Thử lại sau giây lát."
            ) from exc
        return 0
    n = 0
    for row in (rows.data or []):
        if _collect_section_for_sitting(
            row, section, exam,
            unlinked_ids=unlinked.get(str(row["id"]), []),
        ):
            n += 1
    # A sweep is exactly where a paper gets stranded — stamped, then a failure
    # before the status write or the review insert — and the stranded row is
    # invisible to the NEXT sweep (this query selects null stamps only). So
    # every sweep also settles what an earlier one left behind: pressing "Thu
    # bài" / "Thu lại", or advancing, now repairs those rows instead of walking
    # past them. Never raises (Codex review, PR #853).
    reconcile_stalled_sittings(str(exam_id))
    return n


def pending_in_section(exam_id: str, section: str) -> int:
    """How many non-terminal sittings still owe this section — the number the
    admin needs BEFORE a sweep is queued, since the sweep itself now runs in the
    background and can't report back synchronously."""
    col = _SUBMITTED_COL.get(section)
    if not col:
        return 0
    try:
        rows = supabase_admin.table("mock_exam_sittings").select("id, assigned_skills").eq(
            "mock_exam_id", str(exam_id),
        ).is_(col, "null").not_.in_("status", ["released", "void"]).execute()
    except Exception as exc:  # noqa: BLE001
        # Returning 0 turned "we don't know" into a valid count: /collect still
        # answered 202 and the console said it was collecting ZERO papers, while
        # the queued sweep — hitting the same failing database — collected
        # nothing either. The admin found out from a missed-paper warning much
        # later, if at all (Codex review, PR #844).
        logger.exception("[mock-exam] pending count failed exam=%s section=%s", exam_id, section)
        raise MockExamError(
            "Không đọc được danh sách bài chưa nộp — chưa xác nhận được sẽ thu "
            "bao nhiêu bài, nên chưa thu. Thử lại sau giây lát."
        ) from exc
    return sum(1 for row in rows.data or []
               if row.get("assigned_skills") is None or section in row["assigned_skills"])


def _pending_collection_flush_ids(exam_id: str, section: str) -> list[str]:
    """Outstanding papers whose clients have not ACKed their final autosave.

    The exam marker is checked on every pass.  If another invigilator already
    advanced, the advance path owns the idempotent recovery sweep and this
    grace loop must not keep a background task asleep unnecessarily.
    """
    col = _SUBMITTED_COL.get(section)
    if not col:
        return []
    exam = get_published_exam_by_id(str(exam_id)) or {}
    if (exam.get("active_section") != section
            or exam.get("collected_section") != section):
        return []
    rows = (
        supabase_admin.table("mock_exam_sittings")
        .select(f"id,{col},collection_flush_acks")
        .eq("mock_exam_id", str(exam_id))
        .is_(col, "null")
        .not_.in_("status", ["released", "void"])
        .execute().data or []
    )
    return [
        str(row["id"])
        for row in rows
        if not (row.get("collection_flush_acks") or {}).get(section)
    ]


def wait_for_collection_flush(
    exam_id: str,
    section: str,
    *,
    grace_seconds: float = _COLLECTION_FLUSH_GRACE_SECONDS,
    poll_seconds: float = _COLLECTION_FLUSH_POLL_SECONDS,
) -> list[str]:
    """Wait until final-save ACKs arrive, returning IDs that timed out.

    This is intentionally bounded: a disconnected student still has their
    server-held answers force-collected after the grace window.  Database read
    failures consume the remaining grace instead of turning a transient lookup
    failure into an immediate destructive sweep.
    """
    deadline = time.monotonic() + max(0.0, grace_seconds)
    unacked: list[str] = []
    while True:
        try:
            unacked = _pending_collection_flush_ids(exam_id, section)
        except Exception:  # noqa: BLE001 — bounded retry before strict sweep
            logger.exception(
                "[mock-exam] collection-flush lookup failed exam=%s section=%s",
                exam_id, section,
            )
            unacked = ["lookup-failed"]
        if not unacked:
            return []
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            logger.warning(
                "[mock-exam] collection-flush grace expired exam=%s section=%s pending=%s",
                exam_id, section, unacked,
            )
            return unacked
        time.sleep(min(max(0.01, poll_seconds), remaining))


def acknowledge_collection_flush(
    sitting_id: str, user_id: str, section: str,
) -> dict:
    """Persist the owner's ACK after their final section autosave completes."""
    col = _SUBMITTED_COL.get(section)
    if not col:
        raise SittingConflictError("Phần thi không hợp lệ.")
    sitting = get_sitting(sitting_id)
    if not sitting:
        raise NotFoundError("Sitting không tồn tại.")
    if str(sitting.get("user_id")) != str(user_id):
        raise PermissionError("Sitting không thuộc về bạn.")

    # A sweep can win the last millisecond race between the client's final save
    # and this ACK.  Once the canonical section stamp exists, ACK is idempotently
    # settled and the client may close its workspace.
    if sitting.get(col):
        return {"section": section, "acknowledged": True, "settled": True}

    exam = get_published_exam_by_id(str(sitting["mock_exam_id"])) or {}
    if is_retake(exam):
        raise SittingConflictError("Bài test lại không dùng thu bài đồng loạt.")
    if (exam.get("active_section") != section
            or exam.get("collected_section") != section):
        raise SittingConflictError("Phần thi này chưa ở trạng thái thu bài.")

    acks = dict(sitting.get("collection_flush_acks") or {})
    acks[section] = _now().isoformat()
    updated = (
        supabase_admin.table("mock_exam_sittings")
        .update({"collection_flush_acks": acks})
        .eq("id", str(sitting_id))
        .eq("user_id", str(user_id))
        .is_(col, "null")
        .execute().data or []
    )
    if updated:
        return {"section": section, "acknowledged": True, "settled": False}

    # The strict update lost a race to collection.  Re-read canonical state;
    # never manufacture a successful ACK from an empty update.
    fresh = get_sitting(sitting_id) or {}
    if fresh.get(col):
        return {"section": section, "acknowledged": True, "settled": True}
    raise SittingConflictError("Không ghi nhận được xác nhận lưu bài.")


_active_collection_sweeps: set[tuple[str, str]] = set()
_active_collection_sweeps_lock = threading.Lock()
_held_collection_sweeps = threading.local()
_COLLECTION_RESUME_MIN_AGE_SECONDS = 60
_COLLECTION_RESUME_MAX_AGE_SECONDS = 24 * 3600
# The only sitting states in which the database lets a paper become submitted.
_LIVE_SITTING_STATUSES = ("registered", "lrw_in_progress")


def _local_held_sweeps() -> set[tuple[str, str]]:
    held = getattr(_held_collection_sweeps, "keys", None)
    if held is None:
        held = set()
        _held_collection_sweeps.keys = held
    return held


def _claim_collection_sweep(exam_id: str, section: str) -> bool:
    key = (str(exam_id), str(section))
    with _active_collection_sweeps_lock:
        if key in _active_collection_sweeps:
            return False
        _active_collection_sweeps.add(key)
        return True


def _release_collection_sweep(exam_id: str, section: str) -> None:
    with _active_collection_sweeps_lock:
        _active_collection_sweeps.discard((str(exam_id), str(section)))


def _grade_collected_ungraded_attempts(exam_id: str, section: str) -> int:
    """Re-grade L/R attempts whose sitting already holds the submitted stamp
    but whose attempt row is still not ``submitted`` (in_progress or abandoned).

    Closes the crash window between stamping the sitting and finishing the
    attempt grade inside ``_collect_section_for_sitting``. Only live sittings:
    the database refuses to submit a paper of a finalised one, so counting it
    would block the class for good. Raises
    ``MockExamError`` on lookup failure so the caller keeps the sweep open;
    returns the count of attempts whose re-grade failed.
    """
    if section not in _SECTION_ATTEMPT:
        return 0
    col = _SUBMITTED_COL.get(section)
    link_col, table, _ = _SECTION_ATTEMPT[section]
    if not col:
        return 0
    try:
        sittings = _paged(
            lambda: supabase_admin.table("mock_exam_sittings")
            .select(f"id, {link_col}")
            .eq("mock_exam_id", str(exam_id))
            .not_.is_(col, "null")
            .not_.is_(link_col, "null")
            .in_("status", list(_LIVE_SITTING_STATUSES))
            .order("id")
        )
    except Exception as exc:  # noqa: BLE001
        logger.exception(
            "[mock-exam] ungraded-attempt sitting lookup failed exam=%s section=%s",
            exam_id, section,
        )
        raise MockExamError(
            "Không kiểm tra được bài đã thu nhưng chưa chấm — chưa đóng lượt thu bài."
        ) from exc

    attempt_ids = list({str(r[link_col]) for r in sittings if r.get(link_col)})
    if not attempt_ids:
        return 0

    ungraded_ids: list[str] = []
    try:
        for i in range(0, len(attempt_ids), _ID_CHUNK):
            chunk = attempt_ids[i:i + _ID_CHUNK]
            res = (
                supabase_admin.table(table)
                .select("id, status")
                .in_("id", chunk)
                .execute().data or []
            )
            for row in res:
                if row.get("status") != "submitted":
                    ungraded_ids.append(str(row["id"]))
    except Exception as exc:  # noqa: BLE001
        logger.exception(
            "[mock-exam] ungraded-attempt lookup failed exam=%s section=%s",
            exam_id, section,
        )
        raise MockExamError(
            "Không đọc được trạng thái chấm bài — chưa đóng lượt thu bài."
        ) from exc

    grade_fn = (
        _grade_and_finalize_listening if section == "listening"
        else _grade_and_finalize_reading
    )
    failed = 0
    for aid in ungraded_ids:
        try:
            grade_fn(aid)
        except Exception:  # noqa: BLE001
            failed += 1
            logger.exception(
                "[mock-exam] re-grade collected attempt failed exam=%s section=%s attempt=%s",
                exam_id, section, aid,
            )
    return failed


def _run_collection_sweep(
    exam_id: str,
    section: str,
    *,
    log_level: str = "error",
) -> int:
    """Shared sweep for both manual Collect and automatic resume.

    Order is mandatory (1123): force-collect uncollected sittings (strict),
    re-grade any already-stamped L/R attempts still not ``submitted``, then
    mark ``collection_sweep_completed_section`` only when neither leaves work.
    """
    collected = _force_collect_section(exam_id, section, strict=True)
    ungraded_failed = _grade_collected_ungraded_attempts(exam_id, section)
    remaining = pending_in_section(exam_id, section)
    if remaining == 0 and ungraded_failed == 0:
        mark_collection_sweep_completed(exam_id, section)
    else:
        log = logger.warning if log_level == "warning" else logger.error
        log(
            "[mock-exam] sweep incomplete exam=%s section=%s pending=%d ungraded_failed=%d; "
            "advance remains blocked until repair and re-sweep",
            exam_id, section, remaining, ungraded_failed,
        )
    return collected


def resume_stalled_collections() -> dict:
    """Resume sequential exam collection sweeps left open after a restart or blip.

    Skips the 15s flush wait (``updated_at`` is already >= 60s old) and never
    calls ``mark_section_collected`` (which would reset ``updated_at`` and clear
    the completion token). One broken exam never blocks the others.
    """
    now = _now()
    oldest = datetime.fromtimestamp(
        now.timestamp() - _COLLECTION_RESUME_MAX_AGE_SECONDS, tz=timezone.utc
    ).isoformat()
    newest = datetime.fromtimestamp(
        now.timestamp() - _COLLECTION_RESUME_MIN_AGE_SECONDS, tz=timezone.utc
    ).isoformat()
    try:
        candidates = (
            supabase_admin.table("mock_exams")
            .select("id, active_section, collected_section, collection_sweep_completed_section, updated_at")
            .eq("status", "published")
            .not_.in_("exam_mode", list(mock_exam_modes.SELF_PACED_NAMES))
            .in_("active_section", list(_LRW_ORDER))
            .not_.is_("collected_section", "null")
            .gte("updated_at", oldest)
            .lte("updated_at", newest)
            .execute().data or []
        )
    except Exception:  # noqa: BLE001
        logger.exception("[mock-exam] resume_stalled_collections lookup failed")
        return {"resumed": 0, "collected": 0, "errors": 1}

    resumed = 0
    total_collected = 0
    errors = 0
    for exam in candidates:
        exam_id = str(exam.get("id") or "")
        active = exam.get("active_section")
        if (
            not exam_id
            or active not in _LRW_ORDER
            or exam.get("collected_section") != active
            or exam.get("collection_sweep_completed_section") == active
        ):
            continue
        if not _claim_collection_sweep(exam_id, active):
            logger.info(
                "[mock-exam] resume skipped (sweep already running) exam=%s section=%s",
                exam_id, active,
            )
            continue
        try:
            total_collected += _run_collection_sweep(exam_id, active, log_level="warning")
            resumed += 1
        except Exception:  # noqa: BLE001
            errors += 1
            logger.warning(
                "[mock-exam] resume_stalled_collections failed exam=%s section=%s",
                exam_id, active, exc_info=True,
            )
        finally:
            _release_collection_sweep(exam_id, active)
    return {"resumed": resumed, "collected": total_collected, "errors": errors}


def _collecting_for_seconds(exam: dict, now: datetime) -> Optional[int]:
    """Seconds elapsed since collection started while sweep is still incomplete."""
    active = exam.get("active_section")
    if (
        active not in _LRW_ORDER
        or exam.get("collected_section") != active
        or exam.get("collection_sweep_completed_section") == active
    ):
        return None
    updated_at = _parse_ts(exam.get("updated_at"))
    if updated_at is None:
        return None
    return max(0, int((now - updated_at).total_seconds()))


def collect_section_after_flush_grace(
    exam_id: str, admin_id: str, section: str,
) -> dict:
    """Background collect that gives active clients a final-save handshake."""
    key = (str(exam_id), str(section))
    if not _claim_collection_sweep(exam_id, section):
        logger.info(
            "[mock-exam] collect sweep already running exam=%s section=%s; skipping duplicate",
            exam_id, section,
        )
        return {"section": section, "collected": 0, "skipped": True}
    held = _local_held_sweeps()
    held.add(key)
    try:
        wait_for_collection_flush(exam_id, section)
        return collect_section(exam_id, admin_id, section)
    finally:
        held.discard(key)
        _release_collection_sweep(exam_id, section)


def collect_preflight(exam_id: str, section: Optional[str] = None,
                      from_section: Optional[str] = None) -> dict:
    """Validate a collect request and report what it will sweep.

    Split from the sweep itself because the sweep is queued as a background
    task: without this the admin would get a 202 for a request that was always
    going to be rejected, and would learn about it only from the logs.
    """
    exam = get_published_exam_by_id(exam_id)
    if not exam:
        raise NotFoundError(f"Mock exam {exam_id} không tồn tại.")
    if is_retake(exam):
        raise SittingConflictError("Đề test lại tự thu bài theo từng học viên.")
    current = exam.get("active_section") or "not_started"
    # Same stale-screen guard as /advance. Without it a monitor still showing
    # Listening — because another invigilator advanced during the confirm dialog
    # or inside the 5s poll window — sends a request carrying no section
    # identity, and this re-reads the CANONICAL active_section and sweeps
    # READING instead: irreversibly submitting every Reading paper the moment it
    # opened (Codex review, PR #843).
    if from_section and from_section != current:
        raise SittingConflictError(
            f"Màn hình của bạn đang hiển thị phần {from_section!r} nhưng kỳ thi "
            f"đã ở phần {current!r} — có thao tác khác vừa chuyển phần. Tải lại trang."
        )
    target = section or current
    if target not in _LRW_ORDER:
        raise SittingConflictError("Chưa có phần nào đang mở để thu bài.")
    if target not in _configured_sections(exam):
        raise SittingConflictError(f"Kỳ thi này không có phần {target}.")
    # Only the OPEN section or an earlier one may be swept. Without this,
    # /collect?section=writing while Listening is active would stamp every
    # student's future Writing as submitted before they were ever given it —
    # taking papers that do not exist yet (Codex review, PR #844).
    if _seq_index(exam, target) > _seq_index(exam, current):
        raise SittingConflictError(
            f"Phần {target} chưa được mở — chưa có bài để thu."
        )
    pending = pending_in_section(exam_id, target)
    # Catch an existing missed attachment BEFORE the router closes admissions.
    # The learner can still reload and use the normal attach path at this point.
    # A later race is handled by the sweep's incomplete token and scoped repair.
    if (pending and target == current
            and exam.get("collected_section") != target
            and target in _SECTION_ATTEMPT):
        col = _SUBMITTED_COL[target]
        try:
            rows = (
                supabase_admin.table("mock_exam_sittings").select("*")
                .eq("mock_exam_id", str(exam_id))
                .is_(col, "null")
                .not_.in_("status", ["released", "void"])
                .execute().data or []
            )
            unlinked = _unlinked_active_attempts_by_sitting(rows, target, exam)
        except Exception as exc:  # noqa: BLE001
            logger.exception("[mock-exam] collect preflight failed exam=%s section=%s", exam_id, target)
            raise MockExamError(
                "Không kiểm tra được bài làm chưa gắn với kỳ thi — chưa thu bài. "
                "Thử lại sau giây lát."
            ) from exc
        if unlinked:
            logger.error(
                "[mock-exam] collection held exam=%s section=%s unlinked=%s",
                exam_id, target, unlinked,
            )
            raise SittingConflictError(
                "Có bài làm chưa gắn với kỳ thi. Yêu cầu học viên tải lại bài "
                "để liên kết attempt, rồi thử thu bài lần nữa."
            )
    return {"section": target, "pending": pending}



def mark_section_collected(exam_id: str, section: str) -> bool:
    """CLOSE ADMISSIONS for `section` — the canonical "papers are in, next
    section not open yet" state (mig 166).

    Stamping the sittings alone left the pause with no representation on the
    exam row: an eligible student who had not opened the exam yet could create a
    sitting during the pause, and their brand-new row carries no submission
    stamp — so the runner handed them the paper the room had already turned in,
    with the class clock running (Codex review, PR #843). create_sitting() reads
    this and is born submitted.

    The `.eq("active_section", section)` is what keeps a RECOVERY re-sweep of an
    earlier section from pushing a live exam into a pause it is not in.
    """
    updated = supabase_admin.table("mock_exams").update({
        "collected_section": section,
        "collection_sweep_completed_section": None,
    }).eq("id", str(exam_id)).eq("active_section", section).execute().data or []
    return bool(updated)


def mark_collection_sweep_completed(exam_id: str, section: str) -> bool:
    """Publish that the ACK-gated sweep finished for the paused section."""
    updated = (
        supabase_admin.table("mock_exams")
        .update({"collection_sweep_completed_section": section})
        .eq("id", str(exam_id))
        .eq("active_section", section)
        .eq("collected_section", section)
        .execute().data or []
    )
    return bool(updated)


def collect_section(exam_id: str, admin_id: str, section: Optional[str] = None,
                    from_section: Optional[str] = None) -> dict:
    """Admin THU BÀI for the open section — without opening the next one (B4).

    "Thu bài" and "mở phần sau" used to be one irreversible button, so the real
    proctor sequence — take the papers in, check everyone is accounted for, let
    the room breathe, THEN hand out the next section — could not be expressed:
    the moment you collected, the next clock was already running.

    Collecting stamps each sitting's {section}_submitted_at, which makes the
    runner's own isOpenSection test false, so every student drops into the
    waiting room with NO clock running until the admin advances. It ALSO records
    the pause on the exam row so a LATE entrant cannot be handed the collected
    paper — see mark_section_collected().

    `section` defaults to the open one; passing an EARLIER section re-sweeps it,
    which is the recovery path when a background sweep died half-way (a Railway
    restart mid-task) and left papers uncollected behind a moved-on exam.
    """
    target = collect_preflight(exam_id, section, from_section)["section"]
    key = (str(exam_id), str(target))
    already_held = key in _local_held_sweeps()
    if not already_held and not _claim_collection_sweep(exam_id, target):
        logger.info(
            "[mock-exam] collect sweep already running exam=%s section=%s; skipping duplicate",
            exam_id, target,
        )
        return {"section": target, "collected": 0, "skipped": True}
    try:
        mark_section_collected(exam_id, target)
        collected = _run_collection_sweep(exam_id, target, log_level="error")
    finally:
        if not already_held:
            _release_collection_sweep(exam_id, target)
    logger.info("[mock-exam] exam=%s section=%s COLLECTED %d by admin=%s",
                exam_id, target, collected, admin_id)
    return {"section": target, "collected": collected}


def _collect_section_for_sitting(sitting: dict, section: str,
                                 exam: Optional[dict] = None,
                                 *, unlinked_ids: Optional[list[str]] = None) -> bool:
    """Force-collect ONE section of ONE sitting AS-IS (time's up / straggler /
    closed tab). Stamps the collected-at timestamp, grades the bound L/R attempt
    (or promotes Writing) if present, then re-checks terminal reconciliation on
    the sitting's OWN sections (retake → assigned skills; sequential →
    configured). Idempotent + best-effort — never raises. Shared by the admin
    advance sweep and the retake reaper.

    `exam` is the caller's snapshot of this sitting's exam. Both callers already
    hold it — the reaper keyed by exam id, the admin sweep because every row it
    loops over belongs to ONE exam — and every sitting in a given sweep resolves
    to the SAME row, so looking it up per sitting made a class of 30 pay 60
    round-trips inside a timer-driven task. Passing it in keeps the query count
    flat as the class grows (Codex review, PR #851). Omitted → looked up, which
    keeps the function usable standalone."""
    col = _SUBMITTED_COL.get(section)
    if not col or sitting.get(col):
        return False
    # NEVER STAMP A SECTION THIS SITTING DOES NOT OWN. The callers decide WHICH
    # section to sweep from the EXAM (sequential) or from the reaper's own scan,
    # but what a given sitting owes is a property of the SITTING — assigned
    # skills for a retake, configured sections otherwise. Without this a sweep
    # aimed at the wrong mode, or at a section a retake student was never
    # assigned, would stamp a paper that does not exist
    # (Codex adversarial review, 2026-07-26).
    try:
        exam_for_scope = (
            exam if exam is not None
            else get_published_exam_by_id(str(sitting["mock_exam_id"])) or {}
        )
        if section not in _sitting_sections(sitting, exam_for_scope):
            logger.info(
                "[mock-exam] sitting=%s section=%s not owned by this sitting — not swept",
                sitting["id"], section,
            )
            return False
        orphan_ids = (
            unlinked_ids if unlinked_ids is not None
            else _unlinked_active_attempt_ids(sitting, section, exam_for_scope)
        )
        if orphan_ids:
            logger.error(
                "[mock-exam] sitting=%s section=%s has unlinked active attempt(s)=%s "
                "— not stamping submitted",
                sitting["id"], section, orphan_ids,
            )
            return False
    except Exception:  # noqa: BLE001 — scope lookup must not break the sweep
        logger.exception("[mock-exam] sweep preflight failed sitting=%s", sitting["id"])
        return False
    claimed_at = None
    terminal_started = False
    try:
        update: dict = {col: _now_iso()}
        if sitting.get("status") == "registered":
            update["status"] = "lrw_in_progress"
        # ATOMIC CLAIM, not a blind write. The sweep now runs as a background
        # task, so an admin who presses "Thu bài" again — or advances — before
        # the first one finishes queues a SECOND sweep over the same rows. Each
        # snapshots the rows with a null submitted stamp, so without a
        # compare-and-set both tasks proceed to grade the same attempt, and two
        # concurrent Writing sweeps each call _promote_writing_essays() before
        # either has stored essay_task*_id — creating duplicate essays (Codex
        # review, PR #844). Winning the stamp is the right to do the work.
        claimed_at = update[col]
        claim = supabase_admin.table("mock_exam_sittings").update(update).eq(
            "id", sitting["id"],
        ).in_("status", ["registered", "lrw_in_progress"]).is_(col, "null").execute()
        if not claim.data:
            logger.info(
                "[mock-exam] sitting=%s section=%s claim skipped — sitting changed",
                sitting["id"], section,
            )
            return False
        if section in _SECTION_ATTEMPT:
            link_col, _table, _ = _SECTION_ATTEMPT[section]
            attempt_id = sitting.get(link_col)
            if attempt_id:
                grade_fn = (_grade_and_finalize_listening if section == "listening"
                            else _grade_and_finalize_reading)
                grade_fn(str(attempt_id))
        elif section == "writing":
            _promote_writing_essays(str(sitting["id"]))
        logger.info(
            "[mock-exam] sitting=%s section=%s force-collected", sitting["id"], section,
        )
        # Re-check terminal reconciliation now that this section is in.
        fresh = get_sitting(sitting["id"])
        sections = _sitting_sections(fresh, exam_for_scope) if fresh else []
        if fresh and sections and all(fresh.get(_SUBMITTED_COL[s]) for s in sections):
            # PAST THE POINT OF NO RETURN only once _finalise_lrw_sitting
            # actually transitions the sitting out of live status. If another
            # L/R paper is still ungraded, keep the stamp we just claimed so
            # the 60s reaper can finish grading and finalising (1171 / D-1530).
            finalised, after = _finalise_lrw_sitting(
                sitting["id"], exam_for_scope, sitting=fresh,
            )
            if not finalised:
                return after.get("status") != "void"
            terminal_started = True
            _reconcile_terminal(sitting["id"], exam_for_scope)
        return True
    except Exception:  # noqa: BLE001
        logger.exception(
            "[mock-exam] force-collect failed sitting=%s section=%s",
            sitting["id"], section,
        )
        # RELEASE THE CLAIM. The stamp is written BEFORE grading / Writing
        # promotion / terminal reconciliation, so a failure after it left the
        # paper looking submitted to every later sweep — which select only null
        # stamps — while nothing had been graded. The monitor showed it in, the
        # recovery button never offered it, and the attempt stayed ungraded
        # forever (Codex review, PR #844). Rolling the stamp back makes the row
        # claimable again, which is what both the retry and the admin's "thu
        # lại" depend on.
        if terminal_started:
            # Leave the stamp. The row is (or is becoming) terminal; clearing it
            # would strand it in a state no repair path can reach. Reconcile is
            # idempotent, so re-running the sweep or the admin's "thu lại" can
            # still finish the job.
            logger.error(
                "[mock-exam] sitting=%s section=%s failed AFTER the terminal "
                "transition — stamp kept, needs a reconcile retry",
                sitting["id"], section,
            )
            return False
        try:
            # MATCH THE EXACT STAMP WE WROTE. An unconditional clear also erased
            # a DIFFERENT writer's successful submit: the student's own
            # submit_section can land between our claim and our failure, and
            # rolling back blindly deleted their real submission — turning the
            # guard that exists to save a paper into the thing that loses one
            # (Codex adversarial review, 2026-07-26).
            supabase_admin.table("mock_exam_sittings").update({col: None}).eq(
                "id", sitting["id"],
            ).eq(col, claimed_at).execute()
        except Exception:  # noqa: BLE001 — nothing further we can do here
            logger.exception(
                "[mock-exam] force-collect: could not release the claim sitting=%s "
                "section=%s — this paper needs manual attention",
                sitting["id"], section,
            )
        # Report the failure so the caller's count reflects papers ACTUALLY
        # taken. Counting unconditionally told the admin "N bài đã thu" for
        # papers still sitting with the student, and the next poll silently
        # contradicted it (Codex review, PR #843).
        return False


def _retake_section_expired(sitting: dict, exam: dict, section: str, grace_seconds: int) -> bool:
    """True once a STARTED retake section has run past its limit + grace. The
    grace lets a still-connected browser auto-submit first (client owns the
    happy path; the reaper is the closed-tab backstop)."""
    started = _parse_ts(sitting.get(f"{section}_started_at"))
    if not started:
        return False
    from services.mock_exam_modes import extra_section_seconds

    duration = _section_duration_seconds(exam, section) + extra_section_seconds(sitting, section)
    elapsed = (_now() - started).total_seconds()
    return elapsed >= duration + grace_seconds


# PostgREST answers with ONE page and no error when a query outgrows its row
# cap, so any select that can grow with the platform must ask for the next page
# explicitly. `_ID_CHUNK` keeps a generated `in.(...)` list off the URL-length
# limit, which bites earlier than the row cap does.
_PAGE = 1000
_ID_CHUNK = 100


def _paged(build) -> list:
    """Drain every page of `build()` — a zero-arg factory returning a fresh
    query builder (a builder cannot be re-ranged after execute)."""
    out: list = []
    start = 0
    while True:
        page = build().range(start, start + _PAGE - 1).execute().data or []
        out.extend(page)
        if len(page) < _PAGE:
            return out
        start += _PAGE


# Statuses a sitting can be stuck in while its paper is, in fact, fully in.
_STALLED_CANDIDATE = ["registered", "lrw_in_progress", "lrw_submitted",
                      "speaking_pending", "all_submitted"]


def _hold_ungraded_live_sittings(
    rows: list[dict],
    *,
    exams: Optional[dict] = None,
) -> set[str]:
    """Grade the stamped L/R papers of live sittings; return those still ungraded.

    ``fn_guard_mock_paper_attempt`` lets an attempt become ``submitted`` only
    while its sitting is ``registered`` or ``lrw_in_progress`` AND the exam is
    still ``published`` with the matching ``<section>_test_id``. Finalising
    first would therefore leave that paper ungradable for good, and the review
    draft would be written without its band (1123, 1171).

    Stamp age is measured on ``_SUBMITTED_COL[section]`` (not ``updated_at``),
    so submitting the final section never forces an unnecessary 60s wait. If
    the exam is no longer ``published`` or its ``<section>_test_id`` changed,
    the trigger would permanently block grading — allow finalisation and log.
    """
    held: set[str] = set()
    now = _now()
    exam_cache: dict[str, dict | None] = {}
    if exams:
        for k, v in exams.items():
            if isinstance(v, dict) and v:
                exam_cache[str(k)] = v

    def _load_exam_for_guard(exam_id: str) -> tuple[bool, dict | None]:
        """Return (ok, exam_row). ``ok=False`` means DB read failed (must hold)."""
        if exam_id in exam_cache:
            return True, exam_cache[exam_id]
        try:
            res = (
                supabase_admin.table("mock_exams")
                .select("*")
                .eq("id", exam_id)
                .limit(1)
                .execute()
            )
        except Exception:  # noqa: BLE001 — unknown exam state is not "unpublished"
            logger.exception("[mock-exam] finalise guard: exam lookup failed exam=%s", exam_id)
            return False, None
        row = res.data[0] if res.data else None
        exam_cache[exam_id] = row
        return True, row

    for section, (link_col, table, test_col) in _SECTION_ATTEMPT.items():
        by_attempt = {
            str(r[link_col]): r for r in rows
            if r.get(link_col) and r.get(_SUBMITTED_COL[section])
        }
        ids = list(by_attempt)
        for i in range(0, len(ids), _ID_CHUNK):
            chunk = ids[i:i + _ID_CHUNK]
            try:
                found = (
                    supabase_admin.table(table).select("id, status, test_id")
                    .in_("id", chunk).execute().data or []
                )
            except Exception:  # noqa: BLE001 — unknown is not "graded"
                logger.exception("[mock-exam] stalled-sitting attempt lookup failed section=%s", section)
                held.update(str(by_attempt[a]["id"]) for a in chunk)
                continue
            for attempt in found:
                if attempt.get("status") == "submitted":
                    continue
                attempt_id = str(attempt["id"])
                sitting = by_attempt[attempt_id]
                eid = str(sitting.get("mock_exam_id") or "")
                if eid:
                    exam_ok, exam_row = _load_exam_for_guard(eid)
                    if not exam_ok:
                        held.add(str(sitting["id"]))
                        continue
                    if not exam_row or ("status" in exam_row and exam_row.get("status") != "published"):
                        logger.warning(
                            "[mock-exam] finalise guard: allowing ungraded sitting=%s section=%s "
                            "attempt=%s because exam=%s status=%s",
                            sitting["id"], section, attempt_id, eid,
                            (exam_row or {}).get("status"),
                        )
                        continue
                    expected_test = exam_row.get(test_col)
                    if (attempt.get("test_id") is not None
                            and str(expected_test or "") != str(attempt.get("test_id") or "")):
                        logger.warning(
                            "[mock-exam] finalise guard: allowing ungraded sitting=%s section=%s "
                            "attempt=%s because exam %s changed (%s != %s)",
                            sitting["id"], section, attempt_id, test_col,
                            expected_test, attempt.get("test_id"),
                        )
                        continue
                stamped = _parse_ts(sitting.get(_SUBMITTED_COL[section]))
                if (stamped is not None
                        and (now - stamped).total_seconds() < _COLLECTION_RESUME_MIN_AGE_SECONDS):
                    held.add(str(sitting["id"]))
                    continue
                grade_fn = (
                    _grade_and_finalize_listening if section == "listening"
                    else _grade_and_finalize_reading
                )
                try:
                    grade_fn(attempt_id)
                except Exception:  # noqa: BLE001 — one bad paper must not stop the rest
                    logger.exception("[mock-exam] stalled-sitting re-grade failed attempt=%s", attempt_id)
                    held.add(str(sitting["id"]))
    return held


def _finalise_lrw_sitting(
    sitting_id: str,
    exam: Optional[dict] = None,
    *,
    sitting: Optional[dict] = None,
    expected_status: Optional[str] = None,
    check_ungraded: bool = True,
) -> tuple[bool, dict]:
    """Move a live sitting to ``lrw_submitted`` only after stamped L/R papers are graded.

    Never calls ``_reconcile_terminal`` and never raises on read/grading errors
    (1171 / D-1530). Returns ``(finalised, current_sitting)`` so callers can
    check ``current_sitting.get("status") == "void"`` without swallowing 409s.
    """
    sid = str(sitting_id)
    try:
        current = sitting if sitting is not None else get_sitting(sid)
    except Exception:  # noqa: BLE001
        logger.exception("[mock-exam] finalise: sitting lookup failed sitting=%s", sid)
        return False, sitting or {}
    if not current:
        return False, {}
    if current.get("status") not in _LIVE_SITTING_STATUSES:
        return False, current

    if check_ungraded:
        exams_map = {str(current["mock_exam_id"]): exam} if exam else None
        try:
            held = _hold_ungraded_live_sittings([current], exams=exams_map)
        except Exception:  # noqa: BLE001 — never fail caller or release a claim stamp
            logger.exception("[mock-exam] finalise: ungraded check failed sitting=%s", sid)
            held = {sid}
        if sid in held:
            try:
                fresh = get_sitting(sid) or current
            except Exception:  # noqa: BLE001
                logger.exception("[mock-exam] finalise: sitting refresh failed sitting=%s", sid)
                fresh = current
            return False, fresh

    try:
        q = supabase_admin.table("mock_exam_sittings").update({
            "status": "lrw_submitted",
        }).eq("id", sid)
        if expected_status is not None:
            q = q.eq("status", expected_status)
        else:
            q = q.in_("status", ["registered", "lrw_in_progress"])
        transitioned = q.execute()
    except Exception:  # noqa: BLE001
        logger.exception("[mock-exam] finalise: status transition failed sitting=%s", sid)
        return False, current
    if not transitioned.data:
        try:
            fresh = get_sitting(sid) or current
        except Exception:  # noqa: BLE001
            fresh = current
        return False, fresh
    return True, transitioned.data[0]


def reconcile_stalled_sittings(exam_id: Optional[str] = None) -> dict:
    """Finish sittings whose paper is all in but whose finalisation did not land.

    THE HOLE THIS FILLS (Codex review, PR #853). Collecting a section is one
    stamp, then a status write, then a review insert — three calls, no
    transaction. A failure between them leaves a row that:

      · has every section stamped, so `_force_collect_section` (which selects
        only NULL stamps) cannot see it and `_collect_section_for_sitting`
        returns early on it — no re-sweep and no "thu lại" reaches it; and
      · is not terminal, or is terminal with no review row — so it never
        appears in the admin queue either.

    Nothing in the system moved it after that: not the student (their section
    is stamped), not the sweep, not the admin. The result was released to
    nobody, forever. Three shapes, all repaired here:

      A. every section stamped, status registered/lrw_in_progress — the status
         write failed
      B. every section stamped, status lrw_submitted — reconciliation failed
      C. status all_submitted with no review row — the review insert failed
         (reachable from the student submit paths too, not just the sweep)
      D. status speaking_pending with the speaking stamp already in — the same
         gap on the Speaking path

    Idempotent and cheap when healthy: one paged select plus one batched review
    lookup, and normally nothing to do. Returns {"repaired": n}.
    """
    try:
        def _sittings(_c=None):
            q = supabase_admin.table("mock_exam_sittings").select("*").in_(
                "status", _STALLED_CANDIDATE,
            ).order("id")
            return q.eq("mock_exam_id", str(exam_id)) if exam_id else q
        rows = _paged(_sittings)
    except Exception:  # noqa: BLE001
        logger.exception("[mock-exam] stalled-sitting lookup failed exam=%s", exam_id)
        return {"repaired": 0}
    if not rows:
        return {"repaired": 0}

    exams: dict = {}
    fully_in: list = []
    for row in rows:
        eid = str(row["mock_exam_id"])
        if eid not in exams:
            exams[eid] = get_published_exam_by_id(eid) or {}
        sections = _sitting_sections(row, exams[eid])
        if (sections or _speaking_required(row, exams[eid])) and all(row.get(_SUBMITTED_COL[s]) for s in sections):
            fully_in.append(row)
    if not fully_in:
        return {"repaired": 0}

    # An all_submitted row is only stalled if its review row is MISSING. Asking
    # per sitting would put an N+1 on a timer; one chunked lookup answers for
    # the whole batch. A lookup failure must not be read as "no reviews exist" —
    # that would re-drive every healthy terminal sitting — so bail instead.
    terminal_ids = [str(r["id"]) for r in fully_in if r["status"] == "all_submitted"]
    reviewed: set = set()
    if terminal_ids:
        try:
            for i in range(0, len(terminal_ids), _ID_CHUNK):
                chunk = terminal_ids[i:i + _ID_CHUNK]
                reviewed.update(
                    str(r["sitting_id"]) for r in _paged(
                        lambda c=chunk: supabase_admin.table("mock_exam_reviews")
                        .select("sitting_id").in_("sitting_id", c).order("sitting_id")
                    )
                )
        except Exception:  # noqa: BLE001
            logger.exception("[mock-exam] stalled-sitting review lookup failed")
            return {"repaired": 0}

    held = _hold_ungraded_live_sittings(
        [r for r in fully_in if r["status"] in _LIVE_SITTING_STATUSES],
        exams={k: v for k, v in exams.items() if v},
    )

    repaired = 0
    for row in fully_in:
        if str(row["id"]) in held:
            continue                      # paper not graded yet — grade before finalising
        if row["status"] == "all_submitted" and str(row["id"]) in reviewed:
            continue                      # healthy — waiting on the admin
        if row["status"] == "speaking_pending" and not row.get("speaking_completed_at"):
            continue                      # healthy — genuinely waiting on Speaking
        # ...but a speaking_pending row whose speaking IS in should have moved:
        # the same three-call gap exists on that path (D). Decided in memory so
        # a class waiting on Speaking costs no queries per tick.
        try:
            if row["status"] in ("registered", "lrw_in_progress"):
                finalised, _ = _finalise_lrw_sitting(
                    row["id"],
                    exams[str(row["mock_exam_id"])] or None,
                    sitting=row,
                    expected_status=row["status"],
                    check_ungraded=False,
                )
                if not finalised:
                    continue
            _reconcile_terminal(row["id"], exams[str(row["mock_exam_id"])])
            logger.warning(
                "[mock-exam] sitting=%s was stalled at %s with the paper fully in "
                "— finalisation retried", row["id"], row["status"],
            )
            repaired += 1
        except Exception:  # noqa: BLE001 — one bad row must not stop the rest
            logger.exception("[mock-exam] stalled-sitting repair failed sitting=%s", row["id"])
    if repaired:
        logger.info("[mock-exam] reconciled %d stalled sitting(s) exam=%s", repaired, exam_id)
    return {"repaired": repaired}


def reap_unpromoted_writing_sittings(
    *,
    now: Optional[datetime] = None,
    limit: int = _WRITING_PROMOTE_MAX_PROMOTED,
) -> dict:
    """Backstop for mock Writing submissions whose essay row was never linked
    (Mục 856 Nhánh 4 + Điều kiện 5–7). Creates 'pending' essays only — NEVER
    auto-grades (0 AI). Only sweeps submissions between 5m and 14d old; older
    rows are counted and logged. Failing sittings do not consume ``limit``."""
    current = now or _now()
    grace_cutoff = current - timedelta(seconds=_WRITING_PROMOTE_GRACE_SECONDS)
    lookback_cutoff = current - timedelta(days=_WRITING_PROMOTE_LOOKBACK_DAYS)
    summary: dict = {"promoted": 0, "failed": 0, "skipped_old": 0}

    try:
        rows = _paged(
            lambda: supabase_admin.table("mock_exam_sittings")
            .select(
                "id, mock_exam_id, user_id, status, assigned_skills, "
                "writing_submitted_at, writing_not_applicable_at, "
                "writing_submission, essay_task1_id, essay_task2_id"
            )
            .not_.is_("writing_submitted_at", "null")
            .not_.in_("status", ["void", "released"])
            # This runs every minute and the row carries the essay text: leave
            # the fully linked sittings in the database.
            .or_("essay_task1_id.is.null,essay_task2_id.is.null")
            .order("id")
        )
    except Exception:  # noqa: BLE001
        logger.exception("[retake-reaper] unpromoted writing lookup failed")
        return {**summary, "read_failed": True}

    def _has_text(sub: dict, task: str) -> bool:
        return bool(((sub.get(task) or {}).get("text") or "").strip())

    candidates: list[tuple[dict, list[str]]] = []
    old_candidates: list[str] = []
    for row in rows:
        if row.get("status") in ("void", "released"):
            continue
        if row.get("writing_not_applicable_at"):
            continue
        assigned = row.get("assigned_skills")
        if isinstance(assigned, list) and "writing" not in assigned:
            continue
        submitted_ts = _parse_ts(row.get("writing_submitted_at"))
        if submitted_ts is None:
            continue
        if submitted_ts > grace_cutoff:
            continue
        sub = row.get("writing_submission") or {}
        needs = [
            task for task, col in (("task1", "essay_task1_id"), ("task2", "essay_task2_id"))
            if _has_text(sub, task) and not row.get(col)
        ]
        if not needs:
            continue
        if submitted_ts < lookback_cutoff:
            old_candidates.append(str(row["id"]))
            continue
        candidates.append((row, needs))

    review_check_ids = [str(r["id"]) for r, _ in candidates] + old_candidates
    manual_writing: set[str] = set()
    if review_check_ids:
        try:
            for i in range(0, len(review_check_ids), _ID_CHUNK):
                chunk = review_check_ids[i:i + _ID_CHUNK]
                for rvw in _paged(
                    lambda c=chunk: supabase_admin.table("mock_exam_reviews")
                    .select("sitting_id, final_bands")
                    .in_("sitting_id", c)
                    .order("sitting_id")
                ):
                    fb = rvw.get("final_bands") or {}
                    if isinstance(fb, dict) and fb.get("writing") is not None:
                        manual_writing.add(str(rvw["sitting_id"]))
        except Exception:  # noqa: BLE001
            logger.exception("[retake-reaper] unpromoted writing review lookup failed")
            return {**summary, "read_failed": True}

    summary["skipped_old"] = sum(1 for sid in old_candidates if sid not in manual_writing)

    if candidates:
        failed_ids: list[str] = []
        for row, needs in candidates:
            if summary["promoted"] >= limit:
                break
            sid = str(row["id"])
            if sid in manual_writing:
                continue
            _promote_writing_essays(sid, now=current, adopt_any_age=True)
            after = get_sitting(sid) or {}
            still_missing = [
                task for task in needs
                if not after.get("essay_task1_id" if task == "task1" else "essay_task2_id")
            ]
            if still_missing:
                failed_ids.append(sid)
                summary["failed"] += 1
            else:
                summary["promoted"] += 1

        if failed_ids:
            # Log once per sweep with sitting IDs only (no names, no essay text).
            logger.warning(
                "[retake-reaper] unpromoted writing could not create essays sittings=%s",
                failed_ids,
            )

    if summary["skipped_old"]:
        logger.info(
            "[retake-reaper] unpromoted writing skipped_older_than_%dd=%d",
            _WRITING_PROMOTE_LOOKBACK_DAYS, summary["skipped_old"],
        )
    return summary


def close_attempts_of_voided_sittings() -> dict:
    """Close live in-progress L/R attempts whose linked mock sitting is voided.

    Runs from the 60s reaper (`reap_expired_retake_sittings._done`). Handles
    attempts left open when `void_sitting` failed to close them, attempts from
    voids before this fix, and attempts opened concurrently with a void.
    """
    now = _now()
    closed = 0
    read_failed = False

    for table in _LR_ATTEMPT_TABLES:
        try:
            rows = _paged(
                lambda t=table: supabase_admin.table(t)
                .select("id, sitting_id, resume_expires_at")
                .eq("status", "in_progress")
                .not_.is_("sitting_id", "null")
                .order("id")
            )
        except Exception:  # noqa: BLE001 — one table must not block the other
            logger.exception(
                "[mock-exam] void-attempt-reaper: lookup failed table=%s", table,
            )
            read_failed = True
            continue

        candidates: list[dict] = []
        sitting_ids: set[str] = set()
        for row in rows:
            sid = row.get("sitting_id")
            if not sid:
                continue
            expires_at = _parse_ts(row.get("resume_expires_at"))
            if expires_at is not None and expires_at <= now:
                continue
            candidates.append(row)
            sitting_ids.add(str(sid))

        if not sitting_ids:
            continue

        voided_ids: set[str] = set()
        id_list = sorted(sitting_ids)
        try:
            for i in range(0, len(id_list), _ID_CHUNK):
                chunk = id_list[i:i + _ID_CHUNK]
                resp = (
                    supabase_admin.table("mock_exam_sittings")
                    .select("id")
                    .eq("status", "void")
                    .in_("id", chunk)
                    .execute()
                )
                for srow in resp.data or []:
                    if srow.get("id") is not None:
                        voided_ids.add(str(srow["id"]))
        except Exception:  # noqa: BLE001 — one table must not block the other
            logger.exception(
                "[mock-exam] void-attempt-reaper: sitting lookup failed table=%s", table,
            )
            read_failed = True
            continue

        if not voided_ids:
            continue

        for row in candidates:
            if str(row.get("sitting_id")) not in voided_ids:
                continue
            try:
                updated = (
                    supabase_admin.table(table)
                    .update({"status": "abandoned"})
                    .eq("id", str(row["id"]))
                    .eq("status", "in_progress")
                    .execute()
                )
                if updated.data:
                    closed += 1
            except Exception:  # noqa: BLE001 — one row must not stop the sweep
                logger.exception(
                    "[mock-exam] void-attempt-reaper: abandon failed table=%s attempt=%s sitting=%s",
                    table, row.get("id"), row.get("sitting_id"),
                )

    if closed:
        logger.info("[mock-exam] void-attempt-reaper: closed %d attempt(s)", closed)
    summary: dict = {"closed": closed}
    if read_failed:
        summary["read_failed"] = True
    return summary


def reap_expired_retake_sittings(grace_seconds: int = 30) -> dict:
    """Server-side backstop for retake self-timing (no invigilator). For each
    pre-review retake sitting: collect any STARTED section whose per-sitting
    clock ran out (+grace, so a live browser auto-submits first), and — once the
    per-student window has closed — collect every remaining assigned section so
    the sitting finalises even if the student never came back. Idempotent;
    per-sitting failures isolated. Returns {"collected": n, "sittings": m}.

    ALSO runs the platform janitor (reconcile_stalled_sittings) on every tick,
    including the paths that find no retake work — this is the only timer the
    mock subsystem has, and a stranded SEQUENTIAL sitting has nothing else that
    would ever come back for it (Codex review, PR #853)."""
    def _done(collected: int, touched: int, *, read_failed: bool = False) -> dict:
        try:
            resume_stalled_collections()
        except Exception:  # noqa: BLE001 — janitor must never break the tick
            logger.exception("[mock-exam] resume_stalled_collections raised unexpectedly")
        try:
            close_attempts_of_voided_sittings()
        except Exception:  # noqa: BLE001 — void-attempt cleanup must not block the reaper
            logger.exception("[retake-reaper] close_attempts_of_voided_sittings failed")
        reconcile_stalled_sittings()
        # ...and free the seats held by rows that will never progress, so the
        # admin console stops listing phantom "registered" students and nobody
        # is locked out of a future exam by one.
        retire_abandoned_sittings()
        try:
            promote_res = reap_unpromoted_writing_sittings()
            if promote_res.get("read_failed"):
                read_failed = True
        except Exception:  # noqa: BLE001 — must never break existing janitors
            logger.exception("[retake-reaper] unpromoted writing sweep failed")
            read_failed = True
        summary = {"collected": collected, "sittings": touched}
        if read_failed:
            summary["read_failed"] = True
        return summary

    # Narrow at the DATABASE, not in Python. The old sweep pulled EVERY
    # registered/lrw_in_progress sitting across every exam, then did one
    # get_published_exam_by_id per row just to discard the sequential ones —
    # an N+1 whose N is "the whole platform's live sittings", on a timer.
    try:
        retake_exams = {
            e["id"]: e for e in _paged(
                lambda: supabase_admin.table("mock_exams").select("*")
                .in_("exam_mode", list(mock_exam_modes.SELF_PACED_NAMES)).order("id")
            )
        }
    except Exception:  # noqa: BLE001
        logger.exception("[retake-reaper] exam lookup failed")
        return _done(0, 0, read_failed=True)
    if not retake_exams:
        return _done(0, 0)

    # Both queries are PAGED, and the id filter is CHUNKED. Unpaginated, the
    # exam lookup silently returns only the first PostgREST page once historical
    # retake definitions pass the row cap — so an active sitting whose exam id
    # fell off the end is never fetched and never finalised. The generated
    # `in.(...)` URL also grows without bound and can be rejected as too long
    # well before that (Codex review, PR #846).
    exam_ids = list(retake_exams)
    rows: list = []
    try:
        for i in range(0, len(exam_ids), _ID_CHUNK):
            chunk = exam_ids[i:i + _ID_CHUNK]
            rows.extend(_paged(
                lambda c=chunk: supabase_admin.table("mock_exam_sittings").select("*")
                .in_("status", ["registered", "lrw_in_progress"])
                .in_("mock_exam_id", c).order("id")
            ))
    except Exception:  # noqa: BLE001
        logger.exception("[retake-reaper] lookup failed")
        return _done(0, 0, read_failed=True)

    # FR-014: which sittings run back to back, from one read of the audience
    # rows for the whole sweep. Unreadable: skip this sweep rather than reap a
    # chain sitting by the old per-section rule.
    # A flag that cannot be read is unknown, not off: skip the sweep too.
    added_index: Optional[dict] = None
    try:
        if audiences_learner_enabled():
            added_index = _audience_added_index({str(r["mock_exam_id"]) for r in rows})
    except AudienceUnavailableError:
        logger.exception("[retake-reaper] audience flag or lookup failed")
        return _done(0, 0, read_failed=True)

    now = _now()
    # Retake has a clock per sitting, but all due papers for one exam/section
    # share a configured test. Read possible missed attachments once per group
    # rather than once for every blank learner in the timer-driven reaper.
    due_groups: dict[tuple[str, str], list[dict]] = {}
    chain_started: set = set()
    for index, sitting in enumerate(rows):
        if not sitting.get("assigned_skills"):
            continue
        exam_id = str(sitting["mock_exam_id"])
        exam = retake_exams.get(exam_id) or {}
        if not exam:
            continue
        window_until = _parse_ts(sitting.get("retake_open_until"))
        window_closed = bool(window_until and now > window_until)
        if added_index is not None and is_self_paced_chain(sitting, exam, added_index):
            # Plan 5.5: stamp every start that is due, so an expired section is
            # seen below; a started chain runs to its end past open_until.
            try:
                sitting, timeline = advance_self_paced(sitting, exam, now)
            except Exception:  # noqa: BLE001 — one sitting must not stop the sweep
                logger.exception("[retake-reaper] chain stamp failed sitting=%s", sitting.get("id"))
                rows[index] = {**sitting, "assigned_skills": None}  # skip it below too
                continue
            rows[index] = sitting
            if timeline.started_at is not None:
                window_closed = False
                chain_started.add(str(sitting["id"]))
        for section in _sitting_sections(sitting, exam):
            if not sitting.get(_SUBMITTED_COL[section]) and (
                window_closed
                or _retake_section_expired(sitting, exam, section, grace_seconds)
            ):
                due_groups.setdefault((exam_id, section), []).append(sitting)
    unlinked_by_group: dict[tuple[str, str], dict[str, list[str]]] = {}
    failed_groups: set[tuple[str, str]] = set()
    for group, due_rows in due_groups.items():
        try:
            unlinked_by_group[group] = _unlinked_active_attempts_by_sitting(
                due_rows, group[1], retake_exams[group[0]],
            )
        except Exception:  # noqa: BLE001 — one group must not stop another
            logger.exception(
                "[retake-reaper] orphan lookup failed exam=%s section=%s",
                group[0], group[1],
            )
            failed_groups.add(group)

    collected = 0
    touched = 0
    for sitting in rows:
        # Only an exam in retake_exams uses the per-learner timer. A live
        # audience sitting may also carry assigned_skills.
        if not sitting.get("assigned_skills"):
            continue
        exam = retake_exams.get(sitting["mock_exam_id"]) or {}
        if not exam:
            continue
        window_until = _parse_ts(sitting.get("retake_open_until"))
        window_closed = bool(window_until and now > window_until)
        if str(sitting["id"]) in chain_started:
            window_closed = False  # a started back-to-back sitting runs to its end
        did = False
        sections = _sitting_sections(sitting, exam)
        for section in sections:
            if sitting.get(_SUBMITTED_COL[section]):
                continue
            if window_closed or _retake_section_expired(sitting, exam, section, grace_seconds):
                group = (str(sitting["mock_exam_id"]), section)
                if group in failed_groups:
                    continue
                if _collect_section_for_sitting(
                    sitting, section, exam,
                    unlinked_ids=unlinked_by_group.get(group, {}).get(
                        str(sitting["id"]), [],
                    ),
                ):
                    collected += 1
                    did = True
                    sitting = get_sitting(sitting["id"]) or sitting   # refresh for next section's terminal check
        if did:
            touched += 1
        # Retry-reconcile: if a PRIOR pass stamped every assigned section but
        # died before finalising (e.g. an L/R grade write raised after the
        # submitted_at write), this sweep would otherwise `continue` past all
        # sections, never re-finalise, and strand the sitting in lrw_in_progress
        # with no review. Re-run the terminal transition for a fully-stamped but
        # not-yet-terminal sitting.
        elif sections and all(sitting.get(_SUBMITTED_COL[s]) for s in sections) \
                and sitting.get("status") in ("registered", "lrw_in_progress"):
            try:
                finalised, _ = _finalise_lrw_sitting(
                    sitting["id"], exam, sitting=sitting, expected_status=sitting["status"],
                )
                if not finalised:
                    continue  # ungraded, void, or another finalizer won; keep sweeping
                _reconcile_terminal(sitting["id"], exam)
            except SittingConflictError:
                logger.info("[retake-reaper] concurrent finalisation sitting=%s", sitting["id"])
                continue
            touched += 1
    if collected:
        logger.info("[retake-reaper] collected=%d across %d sitting(s)", collected, touched)
    return _done(collected, touched)


def advance_section(exam_id: str, admin_id: str,
                    expected_section: Optional[str] = None) -> dict:
    """Admin advances the shared classroom clock to the NEXT configured section.

    not_started → listening → reading → writing → done (skipping any section
    the exam has no test/prompt for). Every transition out of LRW requires the
    explicit collect flow to have completed its ACK-gated sweep; only then is
    `{next}_started_at` stamped for every sitting's next poll.
    """
    exam = get_published_exam_by_id(exam_id)
    if not exam:
        raise NotFoundError(f"Mock exam {exam_id} không tồn tại.")
    if is_retake(exam):
        # Retake has NO shared clock: each student starts and times each
        # assigned skill themselves. collect_preflight() already refuses this
        # mode; advance did not, so half the gate was missing. The live console
        # hides the button, but a UI is not a guard — a direct API call or a
        # stale admin tab could still walk a retake exam through the sequential
        # state machine and then queue _force_collect_section over it, stamping
        # students' papers outside their own self-timed flow
        # (Codex adversarial review, 2026-07-26).
        raise SittingConflictError(
            "Đề test lại không có phần thi chung để mở — mỗi học viên tự bắt "
            "đầu từng kỹ năng được gán."
        )
    current = exam.get("active_section") or "not_started"
    # `expected_section` is the section the ADMIN was looking at when they
    # clicked. Without it the compare-and-set below only catches requests whose
    # DB reads overlap — two clicks where the first has already committed both
    # read the NEW section and both advance, so the class still skips one.
    # Comparing against the caller's own view turns duplicate user actions into
    # a 409 as well (Codex review, PR #842).
    if expected_section and expected_section != current:
        raise SittingConflictError(
            f"Màn hình của bạn đang hiển thị phần {expected_section!r} nhưng kỳ thi "
            f"đã ở phần {current!r} — có thao tác khác vừa chuyển phần. Tải lại trang."
        )
    if current in _LRW_ORDER and exam.get("collected_section") != current:
        raise SittingConflictError(
            "Phải thu phần thi hiện tại và chờ lưu câu trả lời cuối trước khi "
            "mở phần tiếp theo."
        )
    if (current in _LRW_ORDER
            and exam.get("collection_sweep_completed_section") != current):
        raise SittingConflictError(
            "Hệ thống đang chờ lưu câu trả lời cuối và thu đủ bài của phần này. "
            "Chỉ mở phần tiếp theo sau khi bảng theo dõi xác nhận đã thu xong."
        )
    return _advance_from(exam_id, admin_id, current)


def _advance_from(exam_id: str, admin_id: str, current: str) -> dict:
    """The transition itself, from an EXPLICITLY supplied `current`.

    Split out so the optimistic guard is directly testable: a caller holding a
    stale `current` is exactly the concurrent-advance case, and reproducing it
    with real threads against a fake DB would be flaky theatre. Production
    always reaches here through advance_section, which reads `current` fresh.
    """
    exam = get_published_exam_by_id(exam_id)
    if not exam:
        raise NotFoundError(f"Mock exam {exam_id} không tồn tại.")
    if is_retake(exam):
        # The SAME gate as advance_section, re-asserted on the row this call is
        # actually about to write. advance_section reads the exam, checks the
        # mode, then calls us — and we re-read. `exam_mode` is admin-writable
        # (PATCH /admin/mock-exams/{id}), so a mode flip landing inside that gap
        # passed a check made against the sequential snapshot and then advanced
        # a retake exam anyway (Codex review, PR #851).
        raise SittingConflictError(
            "Đề test lại không có phần thi chung để mở — mỗi học viên tự bắt "
            "đầu từng kỹ năng được gán."
        )
    if current == "done":
        raise SittingConflictError("Kỳ thi đã kết thúc tất cả các phần.")

    paused = exam.get("collected_section") == current
    if current in _LRW_ORDER and not paused:
        raise SittingConflictError(
            "Phải thu phần thi hiện tại và chờ lưu câu trả lời cuối trước khi "
            "mở phần tiếp theo."
        )
    if (current in _LRW_ORDER
            and exam.get("collection_sweep_completed_section") != current):
        raise SittingConflictError(
            "Hệ thống đang chờ lưu câu trả lời cuối và thu đủ bài của phần này. "
            "Chỉ mở phần tiếp theo sau khi bảng theo dõi xác nhận đã thu xong."
        )

    seq = _configured_sections(exam)
    if current == "not_started":
        nxt = seq[0] if seq else "done"
    else:
        if current in seq:
            idx = seq.index(current)
            nxt = seq[idx + 1] if idx + 1 < len(seq) else "done"
        else:
            nxt = "done"

    if nxt in _LRW_ORDER:
        try:
            _require_exam_content_ready(exam, sections=(nxt,))
        except ValueError as exc:
            raise SittingConflictError(str(exc)) from exc

    # Opening the next section ENDS the collected-but-paused state, whatever it
    # was. Leaving it set would keep every sitting created afterwards born with
    # a stale section already stamped submitted.
    update: dict = {
        "active_section": nxt,
        "collected_section": None,
        "collection_sweep_completed_section": None,
    }
    if nxt in _LRW_ORDER:
        update[f"{nxt}_started_at"] = _now_iso()
    elif nxt == "done":
        # The final transition queues a sweep like every other one, so it needs
        # the same grace anchor (mig 167).
        update["done_at"] = _now_iso()
        # ...and it closes the room. Leaving `is_open` true after the last
        # section was the only thing standing between a late arrival and a
        # `registered` sitting on an exam with nothing left to open — a dead row
        # that then holds their one live seat. Closing it here means the
        # invigilator cannot forget (Codex adversarial review, 2026-07-26).
        update["is_open"] = False
    # OPTIMISTIC GUARD (B2). Without `.eq("active_section", current)` two
    # concurrent advances — a double-click, two invigilators, two tabs — both
    # read the same current section and both write. Two failure modes, both
    # silent and both unfair to the class:
    #   · the class skips a whole section, or
    #   · {next}_started_at is re-stamped, RESETTING the countdown and handing
    #     everyone extra time on a section that was already running.
    # Matching on the section we decided from makes the transition win-once.
    #
    # `.neq("exam_mode", "retake")` closes the read-check-write gap for real:
    # the guard above is still a check against a snapshot, so only predicating
    # the WRITE on the mode makes it impossible to advance a row that became a
    # retake in between. The column is NOT NULL DEFAULT 'sequential' (mig 154),
    # so this never silently excludes a legacy row.
    query = supabase_admin.table("mock_exams").update(update).eq(
        "id", str(exam_id),
    ).eq("active_section", current).neq("exam_mode", "retake").neq("exam_mode", "self_paced")
    # Close the collect/advance TOCTOU gap. Every transition out of an LRW
    # section requires BOTH the collected marker and the completed sweep token;
    # direct Advance can therefore never bypass the final-save ACK grace.
    if paused:
        query = query.eq("collected_section", current).eq(
            "collection_sweep_completed_section", current,
        )
    else:
        query = query.is_("collected_section", "null")
    resp = query.execute()
    if not resp.data:
        # Someone else advanced between our read and our write. Report the state
        # that actually holds rather than pretending this call did it.
        fresh = get_published_exam_by_id(exam_id) or {}
        if is_retake(fresh):
            raise SittingConflictError(
                "Đề vừa được chuyển sang chế độ test lại — không còn phần thi "
                "chung để mở. Tải lại trang để xem trạng thái mới nhất."
            )
        if (fresh.get("collected_section") == current
                and fresh.get("collection_sweep_completed_section") != current):
            raise SittingConflictError(
                "Phần thi vừa được thu và vẫn đang đồng bộ câu trả lời cuối. "
                "Chờ xác nhận thu xong trước khi mở phần tiếp theo."
            )
        raise SittingConflictError(
            "Phần thi đã được mở bởi một thao tác khác (hiện đang ở: "
            f"{fresh.get('active_section') or 'không rõ'}). Tải lại trang để xem trạng thái mới nhất."
        )
    logger.info(
        "[mock-exam] exam=%s section %s → %s by admin=%s",
        exam_id, current, nxt, admin_id,
    )
    out = dict(resp.data[0])
    # Collection is now an explicit prerequisite for LRW transitions. The
    # ACK-gated sweep has already completed, so Advance must never queue a
    # second, uncoordinated sweep against the section it just closed.
    out["sweep_section"] = None
    return out


def admin_section_progress(exam_id: str) -> dict:
    """Live per-section submitted/total counts for the admin console — powers
    the "đã nộp X/Y" readout that informs when to advance."""
    exam = get_published_exam_by_id(exam_id)
    if not exam:
        raise NotFoundError(f"Mock exam {exam_id} không tồn tại.")
    rows = supabase_admin.table("mock_exam_sittings").select("*").eq(
        "mock_exam_id", str(exam_id),
    ).neq("status", "void").execute().data or []
    total = len(rows)
    sections: dict = {}
    for s in _LRW_ORDER:
        col = _SUBMITTED_COL[s]
        sections[s] = {
            "submitted": sum(1 for r in rows if r.get(col)),
            "total": total,
        }
    return {"active_section": exam.get("active_section") or "not_started", "sections": sections}


# How long a started-but-silent section goes before the monitor calls it stalled.
# Long enough that a student re-reading a passage isn't flagged, short enough that
# a dropped connection surfaces while the invigilator can still act.
_STALLED_AFTER_SECONDS = 300
# How long after the exam moves on before an uncollected paper is called
# `missed`. The straggler sweep runs in the BACKGROUND (B3), so immediately
# after /advance every not-yet-processed sitting legitimately has no submitted
# stamp — flagging those instantly would raise the interruption banner on every
# normal advance and offer a "Thu lại" that starts a SECOND concurrent sweep
# over the same rows (Codex review, PR #844). Comfortably longer than a sweep
# of a full class, short enough that a genuinely dead sweep still surfaces
# while the invigilator can act.
_SWEEP_GRACE_SECONDS = 180


def _sweep_grace_elapsed(exam: dict, active: str) -> bool:
    """Has the background straggler sweep had time to finish?

    Measured from when the CURRENT section opened, which is the same moment
    /advance queued the sweep for the previous one.
    """
    if active in _LRW_ORDER:
        started = _parse_ts(exam.get(f"{active}_started_at"))
    elif active == "done":
        # 'done' is a real transition with a real time — it just had nowhere to
        # record it until mig 167. Without an anchor this returned True
        # immediately, so a poll taken while the perfectly-healthy FINAL sweep
        # was still running labelled every unprocessed paper 'missed', claimed
        # the sweep had been interrupted, and offered a recollect that would
        # race the sweep still in flight (Codex review, PR #844).
        started = _parse_ts(exam.get("done_at"))
    else:
        started = None
    if not started:
        # Genuinely no anchor: an exam that reached 'done' before mig 167, or a
        # row with no timestamps at all. Don't suppress the verdict forever.
        return True
    return (_now() - started).total_seconds() >= _SWEEP_GRACE_SECONDS


def _seq_index(exam: dict, section: str) -> int:
    """Position of `section` in this exam's configured walk.

    'done' sorts after every real section, 'not_started' before them, so a
    simple `<` comparison answers "has the exam already moved past this?".
    """
    if section == "done":
        return 99
    if section == "not_started":
        return -1
    seq = _configured_sections(exam)
    return seq.index(section) if section in seq else 98


def _self_paced_fields(sitting: Optional[dict], exam: dict, assigned, entry: dict,
                       now: datetime) -> dict:
    """FR-151 monitor fields from the shared timeline (plan 5.5, 5.4 /live).

    The timeline is the post-0086 contract (sections back to back, clock never
    stops). G08-T22 moves the learner path onto it; until then this is what the
    contract says, read from persisted stamps only, and never written back."""
    skills = [s for s in _LRW_ORDER if s in (assigned or [])]
    durations = {s: _section_duration_seconds(exam, s) for s in skills}
    timeline = mock_exam_modes.self_paced_timeline(
        {**(sitting or {}), "assigned_skills": skills}, exam, now,
        durations=durations, gap_seconds=settings.MOCK_SELF_PACED_GAP_SECONDS,
        open_until=(sitting or {}).get("retake_open_until") or entry.get("open_until"),
    )
    iso = lambda v: v.isoformat() if v else None  # noqa: E731
    return {
        "self_paced_state": timeline.state,
        "current_section": timeline.current_section,
        "section_time_left_seconds": timeline.section_time_left_seconds,
        "started_at": iso(timeline.started_at),
        "expected_end_at": iso(timeline.expected_end_at),
    }


def _expected_roster(exam: dict) -> Optional[dict]:
    """Who is SUPPOSED to sit this exam, or None when that is UNKNOWABLE.

    This is the denominator `admin_section_progress` never had: it counts
    sittings, so a student who never opened the exam is invisible and a class of
    20 where 2 never showed reads as a complete 18/18. Sequential draws the
    roster from the exam's cohort; retake from its assignments.

    Returns {key: {"user_id", "name", "skills"}}. The key is the user_id when the
    student has an account and "student:<id>" when they do not — `students.user_id`
    is NULLABLE by design ("link to user account when student gets login", mig
    033), so a cohort member who has never activated is a REAL roster member.
    Filtering them out reproduced the exact bug this endpoint exists to kill: a
    class of 20 with two unactivated members reported 18 expected and those two
    could never show up as absent.

    None is NOT {}. A sequential exam with no cohort has no knowable roster,
    whereas a cohort with nobody in it is a real (empty) answer. Collapsing the
    two made every genuine sitting classify as off-roster, so the console showed
    "0 đã vào thi" and an outside-the-list warning while the class was actually
    sitting the exam.

    MOCKORG-0086: with the ``mock_exam_audiences`` flag on and audience rows
    stored, the roster is the selected audience (several classes, single
    learners). Without rows it falls back here, so an old exam reads as before.
    """
    return _roster_with_source(exam)[0]


def _roster_with_source(exam: dict) -> tuple[Optional[dict], str]:
    """``_expected_roster`` plus where it came from: ``audiences``, ``legacy``
    (flag off or no audience rows), or ``fallback_error`` (the audience read
    failed, so the old roster is shown and the console must say so)."""
    from services import mock_exam_audience_service
    audience, source = mock_exam_audience_service.expected_roster(exam)
    if audience is not None:
        return audience, source
    return _legacy_roster(exam), source


def _legacy_roster(exam: dict) -> Optional[dict]:
    if is_retake(exam):
        rows = supabase_admin.table("mock_exam_assignments").select(
            "user_id, skills, open_until",
        ).eq("exam_id", str(exam["id"])).execute().data or []
        return {
            str(r["user_id"]): {"user_id": str(r["user_id"]), "name": None,
                                "skills": r.get("skills") or [],
                                "open_until": r.get("open_until")}
            for r in rows if r.get("user_id")
        }
    cohort_id = exam.get("cohort_id")
    if not cohort_id:
        return None                      # unknowable — not "nobody"
    from services import class_membership_service
    rows = class_membership_service.active_students_for_cohort(
        supabase_admin, str(cohort_id), "id, user_id, full_name",
    )
    out: dict = {}
    for r in rows:
        uid = r.get("user_id")
        key = str(uid) if uid else f"student:{r['id']}"
        out[key] = {"user_id": str(uid) if uid else None,
                    "name": r.get("full_name"), "skills": None}
    return out


def _answer_progress(rows, answer_key="user_answer", ts_key="answered_at") -> tuple:
    """(answered, last_activity_iso) over a list of persisted answer rows.

    Counts only NON-EMPTY answers — a row exists the moment a field is touched
    and cleared, so counting rows would report progress the student doesn't have.
    """
    answered, last = 0, None
    for r in rows or []:
        if str(r.get(answer_key) or "").strip():
            answered += 1
        ts = r.get(ts_key)
        if ts and (last is None or str(ts) > str(last)):
            last = ts
    return answered, last


def _listening_total_questions(test_id, *, strict: bool = False) -> Optional[int]:
    """How many questions a listening test HAS.

    `listening_tests` has NO question-count column and never has — mig 065
    defines the bundle (test_id/title/themes/…) and the `total_questions` in mig
    056 belongs to `listening_sessions`, a different table. Reading a phantom
    column made PostgREST answer 42703 ("column … does not exist"), which is an
    exception, not an empty result — so the invigilator console 500'd on EVERY
    exam that had a listening test (2026-07-26).

    Counted from the SAME answer key the grader uses, so the denominator can
    never disagree with the graded total, and it stays right for a mini-test /
    drill instead of assuming the Cambridge 40. Two queries per EXAM (not per
    student). None when it cannot be determined — the console renders "12"
    instead of "12/40" rather than failing.
    """
    if not test_id:
        return None
    try:
        from services import listening_test_grader as grader
        section_ids = [r["id"] for r in (
            supabase_admin.table("listening_content").select("id")
            .eq("test_id", str(test_id)).execute().data or []
        )]
        rows = (supabase_admin.table("listening_exercises").select("payload")
                .in_("content_id", section_ids).execute().data or []) if section_ids else []
        key = grader.collect_answer_key(rows)
        if strict and not key:
            raise LookupError(f"listening test {test_id} has no answer key")
        # The grader expands self_check to the whole mcq_multi selection group.
        # 0 = every question is self-check: a real paper that has no score.
        return (grader.grade_attempt([], key)["max_score"] or None) if key else None
    except Exception:  # noqa: BLE001 — a denominator is never worth a 500
        if strict:
            raise
        logger.warning("[mock-exam] listening total lookup failed test=%s", test_id)
        return None


def _reading_total_questions(test_id, *, strict: bool = False) -> Optional[int]:
    """Reading's counterpart. `reading_tests.total_questions` IS a real column
    (mig 086), but the read is guarded all the same: this powers a live console
    polled every few seconds during an exam, and no denominator is worth taking
    the whole board down for."""
    if not test_id:
        return None
    try:
        row = supabase_admin.table("reading_tests").select("total_questions").eq(
            "id", str(test_id)).limit(1).execute().data or []
        total = (row[0].get("total_questions") if row else None) or None
        if strict and total is None:
            raise LookupError(f"reading test {test_id} has no question count")
        return total
    except Exception:  # noqa: BLE001
        if strict:
            raise
        logger.warning("[mock-exam] reading total lookup failed test=%s", test_id)
        return None


def _sitting_recency(s: dict) -> tuple:
    """Sort key that picks the sitting the invigilator actually means: a
    not-yet-released attempt always beats a released one, then newest wins."""
    return (0 if s.get("status") == "released" else 1,
            str(s.get("created_at") or ""))


def admin_live_monitor(exam_id: str) -> dict:
    """Per-STUDENT live state for the invigilator console (one poll, no N+1).

    `admin_section_progress` answers "how many submitted" and nothing else — it
    cannot say who is still working, who is sitting on a blank paper, who
    dropped off, or who never arrived. This does, for the whole roster at once:

      · the shared section clock (what's open, how long is left)
      · the expected roster vs who actually opened a sitting
      · per section per student: submitted / working / waiting, how many answers
        the SERVER holds, and when the last one landed

    Everything is read from persisted state — no new client telemetry — so a
    student whose browser is gone still reports truthfully (their answer count
    simply stops moving, which is exactly the signal the invigilator needs).
    """
    exam = get_published_exam_by_id(exam_id)
    if not exam:
        raise NotFoundError(f"Mock exam {exam_id} không tồn tại.")
    retake = is_retake(exam)
    active = exam.get("active_section") or "not_started"

    rows_raw = supabase_admin.table("mock_exam_sittings").select("*").eq(
        "mock_exam_id", str(exam_id),
    ).neq("status", "void").execute().data or []
    # A student CAN hold more than one non-void sitting for the same exam: the
    # one-live-per-user index only covers registered/lrw_in_progress, so an
    # already-released attempt sits alongside a fresh one. An unordered dict
    # comprehension kept whichever row PostgREST returned last, so the console
    # could show the OLD released attempt's answers and submission stamps while
    # the student is mid-exam. Pick deterministically (Codex review, PR #833).
    by_user: dict = {}
    for s in rows_raw:
        uid = str(s["user_id"])
        cur = by_user.get(uid)
        if cur is None or _sitting_recency(s) > _sitting_recency(cur):
            by_user[uid] = s
    sittings = list(by_user.values())

    # ── batched lookups (never per student) ──────────────────────────
    l_ids = [s["listening_attempt_id"] for s in sittings if s.get("listening_attempt_id")]
    r_ids = [s["reading_attempt_id"] for s in sittings if s.get("reading_attempt_id")]
    l_attempts = {}
    for i in range(0, len(l_ids), _ID_CHUNK):
        chunk = l_ids[i:i + _ID_CHUNK]
        for r in (supabase_admin.table("listening_test_attempts")
                  .select("id, status, answers")
                  .in_("id", chunk).execute().data or []):
            l_attempts[r["id"]] = r
    r_attempts, r_answers = {}, {}
    if r_ids:
        for i in range(0, len(r_ids), _ID_CHUNK):
            chunk = r_ids[i:i + _ID_CHUNK]
            for r in (supabase_admin.table("reading_test_attempts")
                      .select("id, status")
                      .in_("id", chunk).execute().data or []):
                r_attempts[r["id"]] = r
        # 20 attempts × up to 40 answers = 800 rows per chunk (fits in one page;
        # still drained via _paged and deduplicated by (attempt_id, q_num) since
        # reading_attempt_answers has no `id` column).
        seen_r_answers: set[tuple[str, object]] = set()
        for i in range(0, len(r_ids), 20):
            chunk = r_ids[i:i + 20]
            for row in _paged(
                lambda c=chunk: supabase_admin.table("reading_attempt_answers")
                .select("attempt_id, q_num, user_answer, answered_at")
                .in_("attempt_id", c)
                .order("attempt_id")
                .order("q_num")
            ):
                key = (str(row["attempt_id"]), row.get("q_num"))
                if key in seen_r_answers:
                    continue
                seen_r_answers.add(key)
                r_answers.setdefault(key[0], []).append(row)

    totals = {
        "listening": _listening_total_questions(exam.get("listening_test_id")),
        "reading":   _reading_total_questions(exam.get("reading_test_id")),
    }

    roster, roster_source = _roster_with_source(exam)
    roster_known = roster is not None
    roster = roster or {}
    from services.mock_review_workflow import resolve_display_names
    # Only real account ids can be resolved against `users`; an unactivated
    # cohort member has no row there and carries students.full_name instead.
    names = resolve_display_names(
        {e["user_id"] for e in roster.values() if e.get("user_id")} | set(by_user)
    )

    now = _now()
    speaking_required = bool(exam.get("speaking_topic_set")) and not retake
    from services import mock_exam_audience_service
    # self_paced_* fields (FR-151) ride the same flag as the audience roster.
    audiences_on = retake and mock_exam_audience_service.enabled()

    def _section_state(sitting, section):
        """One student's state in one section — persisted facts only."""
        if not sitting:
            return {"state": "absent", "answered": None, "total": totals.get(section),
                    "submitted_at": None, "last_activity_at": None, "live": True}
        if sitting.get(_SUBMITTED_COL[section]):
            state = "submitted"
        elif retake:
            state = "working" if sitting.get(f"{section}_started_at") else "waiting"
        elif active == section:
            state = "working"
        elif (_seq_index(exam, section) < _seq_index(exam, active)
              and _sweep_grace_elapsed(exam, active)):
            # The exam moved PAST this section, the sweep has had time to run,
            # and still no paper was taken — so the sweep died (a restart
            # mid-task). "waiting" would read as "not their turn yet", the
            # opposite of the truth, and would hide recoverable lost work.
            state = "missed"
        else:
            state = "waiting"

        answered = last = None
        live = True
        if section == "listening":
            att = l_attempts.get(str(sitting.get("listening_attempt_id") or ""))
            if att:
                answered, last = _answer_progress(att.get("answers") or [])
            elif state == "working":
                # In the open section with NO attempt bound: the runner is still
                # loading, or attempt creation failed. Either way the server
                # holds nothing for them. Leaving this None hid exactly this
                # student from the "trắng" filter, which only matches 0 — so the
                # one person who most needs checking on was the one the
                # invigilator could not see (Codex review, PR #833).
                answered = 0
        elif section == "reading":
            aid = str(sitting.get("reading_attempt_id") or "")
            if aid in r_attempts:
                answered, last = _answer_progress(r_answers.get(aid, []))
            elif state == "working":
                answered = 0
        else:
            # Writing autosaves to the server during the section (A2), so the
            # word count IS live now — `answered` is words, not questions, and
            # `total` stays None because Writing has no denominator.
            ws = (sitting.get("writing_submission") or {})
            if ws:
                answered = sum(int((ws.get(t) or {}).get("word_count") or 0)
                               for t in ("task1", "task2"))
                # The autosave stamps submitted_at on each task blob every time,
                # so the later of the two IS the last keystroke that reached us —
                # the same "have they gone quiet" signal L/R get from answered_at.
                last = max(
                    (str((ws.get(t) or {}).get("submitted_at") or "")
                     for t in ("task1", "task2")),
                    default="",
                ) or sitting.get("writing_submitted_at")
            else:
                # Nothing has arrived yet. 0 words is the truth once autosave is
                # running, but only after the student has actually been in the
                # section — before that there is simply no signal.
                answered = 0 if state == "working" else None

        stalled = bool(
            state == "working" and live and last
            and (now - (_parse_ts(last) or now)).total_seconds() > _STALLED_AFTER_SECONDS
        )
        return {
            "state": state, "answered": answered, "total": totals.get(section),
            "submitted_at": sitting.get(_SUBMITTED_COL[section]),
            "last_activity_at": last, "live": live, "stalled": stalled,
        }

    students = []
    # Roster keys are user_ids for activated students and "student:<id>" for
    # cohort members with no account; sitting keys are always user_ids, so a
    # roster member who HAS an account collapses onto the same key as their
    # sitting and is listed once.
    configured = _configured_sections(exam)
    for key in set(roster) | set(by_user):
        entry = roster.get(key) or {}
        uid = entry.get("user_id") if key in roster else key
        sitting = by_user.get(uid) if uid else None
        assigned = (sitting.get("assigned_skills") if sitting else None) \
            or entry.get("skills")
        if retake:
            mine = [s for s in _LRW_ORDER if s in (assigned or [])]
            student_speaking_required = (
                "speaking" in assigned if assigned is not None else speaking_required
            )
        else:
            mine = ([s for s in configured if s in assigned]
                    if assigned is not None else list(configured))
            student_speaking_required = (
                speaking_required and (assigned is None or "speaking" in assigned)
            )
        sections = {s: _section_state(sitting, s) for s in mine}
        self_paced = (_self_paced_fields(sitting, exam, assigned, entry, now)
                      if retake and audiences_on else {})
        students.append({
            **self_paced,
            "user_id":       uid,
            # An unactivated cohort member has no `users` row, so their name
            # comes off the students record instead of resolving to "—".
            "student_name":  names.get(uid) or entry.get("name") or "—",
            "sitting_id":    (sitting or {}).get("id"),
            "status":        (sitting or {}).get("status") or "chưa vào",
            "started":       bool(sitting),
            # A sitting from someone outside the cohort/assignment list — they
            # are doing the exam but nobody put them on the roster. When the
            # roster is UNKNOWN nobody can be classified as outside it, so
            # everyone counts as in — otherwise a no-cohort exam reports zero
            # arrivals while the class is sitting it.
            "in_roster":     (not roster_known) or (key in roster),
            "assigned_skills": assigned,
            "sections":      sections,
            "speaking": {
                "required":  student_speaking_required,
                "count":     len((sitting or {}).get("speaking_session_ids") or []),
                "completed_at": (sitting or {}).get("speaking_completed_at"),
            },
            "needs_retest":  bool((sitting or {}).get("needs_retest")),
            # Soft signals from the runner. Surfaced here rather than written and
            # forgotten — a column nobody reads is exactly the criticism that
            # produced the pacing page. Informational: never a penalty.
            "integrity":     {
                k: v for k, v in ((sitting or {}).get("integrity") or {}).items()
                if k in _INTEGRITY_COUNTERS and v
            },
        })
    students.sort(key=lambda r: (r["student_name"] or "").lower())

    section_rollup = {}
    for s in _configured_sections(exam):
        rows = [st["sections"].get(s) for st in students if st["sections"].get(s)]
        section_rollup[s] = {
            "submitted": sum(1 for r in rows if r["state"] == "submitted"),
            "working":   sum(1 for r in rows if r["state"] == "working"),
            "absent":    sum(1 for r in rows if r["state"] == "absent"),
            # Papers the exam moved past without ever taking in — a sweep that
            # died. The console offers a re-collect for exactly this.
            "missed":    sum(1 for r in rows if r["state"] == "missed"),
            "expected":  len(rows),
        }

    return {
        "exam": {
            "id": exam["id"], "code": exam.get("code"), "title": exam.get("title"),
            # Legacy name for the current console; the new name beside it
            # (MOCKORG-0086 plan 5.5 point 2) until T32/T34 switch the UI.
            "exam_mode": mock_exam_modes.legacy_name(exam.get("exam_mode") or "sequential"),
            "exam_mode_v2": mock_exam_modes.normalize(exam.get("exam_mode") or "sequential"),
            # MOCKORG-0086: audiences | legacy | fallback_error (CR R2 #2565).
            "roster_source": roster_source,
            "status": exam.get("status"), "is_open": bool(exam.get("is_open")),
            "active_section": active,
            # The pause between "thu bài" and "mở phần sau". active_section is
            # deliberately unchanged during it, so without this the console kept
            # rendering AND TICKING the collected section's clock — contradicting
            # the clock-free break it had just told the invigilator about
            # (Codex review, PR #843).
            "collected_section": exam.get("collected_section"),
            # A collected marker closes the paper immediately; this second
            # token becomes equal only after the ACK-gated background sweep
            # has finished. The console uses the distinction to keep Advance
            # disabled while final client saves are still being coordinated.
            "collection_sweep_completed_section": exam.get(
                "collection_sweep_completed_section"
            ),
            "collecting_for_seconds": _collecting_for_seconds(exam, _now()),
            "section_started_at": exam.get(f"{active}_started_at") if active in _LRW_ORDER else None,
            "section_duration_seconds": (
                _section_duration_seconds(exam, active) if active in _LRW_ORDER else None),
            # None while paused: there is no running clock to report.
            "section_time_left_seconds": (
                None if exam.get("collected_section") == active
                else section_time_remaining_seconds(exam, active)),
            "configured_sections": _configured_sections(exam),
            "cohort_id": exam.get("cohort_id"),
        },
        "roster": {
            # None (not 0) when the exam has no cohort — "unknown" and "nobody"
            # are different answers to "how many should be here". An EMPTY
            # cohort is a real 0 and must not be reported as unknown.
            "expected":   len(roster) if roster_known else None,
            # Counted over ROSTER MEMBERS only. Including an off-roster sitting
            # here would inflate `started` against an `expected` that never
            # contained them, and the console renders the difference as "vắng" —
            # a walk-in would silently cancel out a genuine absentee.
            "started":    sum(1 for s in students if s["started"] and s["in_roster"]),
            "not_started": [s["student_name"] for s in students
                            if not s["started"] and s["in_roster"]],
            "off_roster": [s["student_name"] for s in students if not s["in_roster"]],
        },
        "sections":  section_rollup,
        "students":  students,
        "server_time": _now_iso(),
    }


# A gap this long between two answers is a pause worth showing the teacher —
# short enough to catch a stall, long enough not to flag normal reading.
_PACING_LONG_GAP_SECONDS = 90
# Answers landing in the closing minutes: the shape of a rushed finish.
_PACING_TAIL_SECONDS = 300


def _section_total(exam: dict, section: str, *, fallback: int = 0):
    """How many questions this section HAS — from the test definition.

    `grading_details` was the old source, and it is populated only on
    submission. The primary caller is the live console, i.e. a student who is
    still working: their attempt has answers and an empty grading_details, so
    the page rendered "17" instead of "17/40" for the whole section (Codex
    review, PR #848). The graded length stays as the fallback for an attempt
    whose test row has since gone.

    Shares its sources with the live console. This used to select
    `total_questions` off `listening_tests` too — a column that does not exist —
    so Listening silently fell through to the graded length here (the same read
    that DID 500 the console, only swallowed). Same bug, quieter symptom.
    """
    lookup = {"listening": (_listening_total_questions, "listening_test_id"),
              "reading":   (_reading_total_questions, "reading_test_id")}.get(section)
    if lookup:
        fn, col = lookup
        total = fn(exam.get(col))
        if total:
            return total
    return fallback or None


def sitting_pacing(sitting_id: str) -> dict:
    """How a student SPENT the exam, reconstructed from data already stored.

    Every answer write stamps `answered_at` — Listening on the attempt's JSONB
    array, Reading on reading_attempt_answers (mig 088). Nobody has ever read
    them. Together they give the order answers actually landed in, the pauses
    between them, and where the work stopped.

    HONEST LIMITS, because this is a teaching tool and a misread would be worse
    than no tool:
      · answered_at is OVERWRITTEN on each save, so it is the LAST touch of a
        question, not the first. Order here is "order last worked on", which is
        why revisiting shows up as a paper-order mismatch rather than a count.
      · `gap_seconds` is therefore time-since-the-previous-answer-landed, not
        time-spent-thinking-about-this-question. It brackets it; it isn't it.
      · A student who answered nothing leaves no trace at all — absence of
        timeline is not evidence of absence of effort.
    """
    sitting = get_sitting(sitting_id)
    if not sitting:
        raise NotFoundError(f"Sitting {sitting_id} không tồn tại.")
    exam = get_published_exam_by_id(sitting["mock_exam_id"]) or {}
    retake = is_retake(exam)

    from services.mock_review_workflow import resolve_display_names
    names = resolve_display_names([sitting.get("user_id")])

    def _section_window(section):
        """(started_at, ended_at) for this section — per-exam for a sequential
        sitting (one classroom clock), per-sitting for a retake."""
        started = _parse_ts(
            sitting.get(f"{section}_started_at") if retake
            else exam.get(f"{section}_started_at")
        )
        ended = _parse_ts(sitting.get(_SUBMITTED_COL[section]))
        return started, ended

    def _timeline(stamps, section, answered=None):
        """[{q_num, at, gap_seconds, is_answered}] in the order the saves landed.

        `stamps` is (q_num, answered_at, is_answered). The flag rides along
        because the timeline counts every timestamped save — clearing a field IS
        activity, and dropping those made the last touch look older than it was
        — while the KPIs that mean "an answer" must not count a blank.
        """
        started, ended = _section_window(section)
        rows = sorted(
            ((q, _parse_ts(at), bool(ok)) for q, at, ok in stamps if at),
            key=lambda r: r[1],
        )
        out, prev = [], started
        for q, at, ok in rows:
            gap = int((at - prev).total_seconds()) if prev else None
            out.append({"q_num": q, "at": at.isoformat(), "gap_seconds": gap,
                        "is_answered": ok})
            prev = at
        summary = {
            "started_at":  started.isoformat() if started else None,
            "ended_at":    ended.isoformat() if ended else None,
            "answered":    len(out) if answered is None else answered,
            "total":       None,
            "timeline":    out,
            # Answers landing in the closing minutes — the shape of a rushed
            # finish, which a raw score never shows. Counts only saves that left
            # an ANSWER behind: a field cleared in the last five minutes is
            # activity for the timeline but is not an answer, and counting it
            # incremented "Đáp án 5 phút cuối" past what `answered` allows
            # (Codex review, PR #848).
            "answers_in_final_minutes": (
                sum(1 for r in out
                    if r["is_answered"]
                    and ended and (ended - _parse_ts(r["at"])).total_seconds() <= _PACING_TAIL_SECONDS)
                if ended else None
            ),
            # Where the work stopped relative to the section end. A big number
            # means they gave up (or dropped off) well before time.
            "idle_tail_seconds": (
                int((ended - _parse_ts(out[-1]["at"])).total_seconds())
                if (ended and out) else None
            ),
            "long_gaps": [r for r in out
                          if r["gap_seconds"] and r["gap_seconds"] >= _PACING_LONG_GAP_SECONDS],
            # Did they work straight down the paper, or jump around? Jumping is
            # not bad in itself — it is how a strong candidate skips and returns
            # — but it is invisible in the score.
            #
            # None, not True, for an empty timeline: comparing two empty lists
            # is trivially equal, so a sitting with no timestamped answers
            # rendered "Làm theo thứ tự đề: Có" right beside its own message
            # that nothing was saved. With no observations the order is UNKNOWN
            # (Codex review, PR #848).
            "worked_in_paper_order": (
                ([r["q_num"] for r in out] == sorted(r["q_num"] for r in out))
                if out else None
            ),
        }
        return summary

    sections: dict = {}

    # EVERY assigned L/R section gets an entry, attempt or no attempt. Creating
    # them only when an attempt id exists made an assigned section VANISH from
    # the page when the attempt had not been created yet — or its creation
    # failed, a state admin_live_monitor() explicitly supports — so an L/R-only
    # retake could open a completely blank pacing page instead of saying that no
    # answers were saved (Codex review, PR #848).
    for _sec in _sitting_sections(sitting, exam):
        if _sec in ("listening", "reading"):
            sections[_sec] = _timeline([], _sec, answered=0)
            sections[_sec]["total"] = _section_total(exam, _sec)

    lid = sitting.get("listening_attempt_id")
    if lid:
        rows = supabase_admin.table("listening_test_attempts").select(
            "answers, grading_details",
        ).eq("id", str(lid)).limit(1).execute().data or []
        answers = (rows[0].get("answers") or []) if rows else []
        # Every timestamped save is activity, INCLUDING clearing an answer:
        # both save paths persist the empty value with a fresh answered_at.
        # Filtering those out made the last touch look older than it was,
        # inflated idle_tail_seconds, hid a long gap, and reconstructed the
        # wrong work order (Codex review, PR #848). The answered COUNT still
        # counts only non-empty values.
        sections["listening"] = _timeline(
            [(a.get("q_num"), a.get("answered_at"),
              bool(str(a.get("user_answer") or "").strip()))
             for a in answers if a.get("answered_at")],
            "listening",
            answered=sum(1 for a in answers if str(a.get("user_answer") or "").strip()),
        )
        sections["listening"]["total"] = _section_total(
            exam, "listening",
            fallback=len(rows[0].get("grading_details") or []) if rows else 0,
        )

    rid = sitting.get("reading_attempt_id")
    if rid:
        rows = supabase_admin.table("reading_attempt_answers").select(
            "q_num, user_answer, answered_at",
        ).eq("attempt_id", str(rid)).execute().data or []
        sections["reading"] = _timeline(
            [(r.get("q_num"), r.get("answered_at"),
              bool(str(r.get("user_answer") or "").strip()))
             for r in rows if r.get("answered_at")],
            "reading",
            answered=sum(1 for r in rows if str(r.get("user_answer") or "").strip()),
        )
        att = supabase_admin.table("reading_test_attempts").select(
            "grading_details",
        ).eq("id", str(rid)).limit(1).execute().data or []
        sections["reading"]["total"] = _section_total(
            exam, "reading",
            fallback=len(att[0].get("grading_details") or []) if att else 0,
        )

    # Writing has no per-question stamps; what it has (since A2) is an autosaved
    # draft with a word count and a last-saved time per task.
    #
    # A retake may be assigned Listening and/or Reading only — assigned_skills
    # is the canonical retake scope (_sitting_sections). Rendering a blank
    # Writing block for those students told the teacher they were missing work
    # nobody ever asked them for (Codex review, PR #848).
    if "writing" not in _sitting_sections(sitting, exam):
        return _pacing_payload(sitting, exam, names, sections)

    ws = sitting.get("writing_submission") or {}
    w_started, w_ended = _section_window("writing")
    sections["writing"] = {
        "started_at": w_started.isoformat() if w_started else None,
        "ended_at":   w_ended.isoformat() if w_ended else None,
        "tasks": [
            {
                "task": t,
                "word_count":   (ws.get(t) or {}).get("word_count"),
                "last_saved_at": (ws.get(t) or {}).get("submitted_at"),
            }
            for t in ("task1", "task2")
        ],
    }

    return _pacing_payload(sitting, exam, names, sections)


def _pacing_payload(sitting: dict, exam: dict, names: dict, sections: dict) -> dict:
    return {
        "sitting_id":   str(sitting["id"]),
        "student_name": names.get(str(sitting.get("user_id")), "—"),
        "exam_code":    exam.get("code"),
        "status":       sitting.get("status"),
        # The exam this sitting belongs to, so a page linking BACK to the live
        # console can return to the same classroom instead of whichever exam
        # happens to be first in the list (Codex review, PR #848).
        "exam_id":      str(sitting.get("mock_exam_id")),
        "sections":     sections,
        # Mục 1263 · D-1657: reuse 1241's exam_writing_labels so pacing names
        # Writing tasks by prompt type instead of storage slot.
        "writing_labels": exam_writing_labels(exam) if "writing" in sections else {},
        # Stated in the payload so a UI cannot quietly present these as exact
        # per-question think-time.
        "caveats": {
            "answered_at_is_last_touch": True,
            "gap_is_time_since_previous_answer": True,
        },
    }


def live_exams_using(kind: str, content_id) -> list[dict]:
    """Kỳ thi CHƯA lưu trữ đang dùng nội dung này — [{id, code}].

    Powers the refusal when an admin tries to hand a reserved paper back to the
    student library. Returning the exams, not a bool, is the point: "không trả
    về được" with no reason makes the admin guess which exam to archive first.

    ARCHIVED exams deliberately do NOT count (decided 2026-07-27). That means a
    paper from a finished, archived exam CAN go back to the library — and the
    next cohort could then practise exactly what the last one sat. The button
    says so before it acts; the decision to allow it is the operator's.

    Fail CLOSED: unable to prove nothing is using it is not the same as proving
    nothing is.
    """
    col = {
        "reading":   ("reading_test_id",),
        "listening": ("listening_test_id",),
        "writing":   ("writing_task1_prompt_id", "writing_task2_prompt_id"),
    }.get(kind)
    if not col or not content_id:
        raise ValueError(f"kind không hợp lệ: {clip_user_value(kind)!r}")
    try:
        rows = supabase_admin.table("mock_exams").select(
            "id, code, status, " + ", ".join(col),
        ).neq("status", "archived").execute().data or []
    except Exception as exc:  # noqa: BLE001
        logger.exception("[mock-exam] live-exam lookup failed %s/%s", kind, content_id)
        raise MockExamError(
            "Không kiểm tra được đề này có đang dùng cho kỳ thi nào không — "
            "chưa trả về thư viện được. Thử lại sau giây lát."
        ) from exc
    return [
        {"id": r["id"], "code": r.get("code")}
        for r in rows
        if any(str(r.get(c) or "") == str(content_id) for c in col)
    ]


def assert_can_unreserve(kind: str, content_id) -> None:
    """Raise if handing this content back to the library would pull a paper out
    from under a live exam."""
    live = live_exams_using(kind, content_id)
    if live:
        names = ", ".join(x["code"] or x["id"] for x in live)
        raise SittingConflictError(
            f"Không trả về thư viện được: đề này đang được kỳ thi {names} sử dụng. "
            "Lưu trữ kỳ thi đó trước, hoặc đổi đề của kỳ thi."
        )


def reserved_test_ids(kind: str) -> set:
    """Reading/listening test ids assigned to any non-archived mock exam.

    Used ONLY to hide those tests from the normal student reading/listening
    practice lists, so students can't self-practice on content that's staged
    as an upcoming mock exam. This does NOT make a test exclusive to one mock
    exam — the same reading test may be assigned to several mock exams, so the
    admin create-exam picker (admin_available_reading_tests) deliberately
    ignores this set (2026-07-12)."""
    col = {"reading": "reading_test_id", "listening": "listening_test_id"}.get(kind)
    if not col:
        return set()
    # Fail-open: if the reservation lookup errors, don't break the practice list —
    # a reserved test may momentarily show, which is far better than a 500.
    try:
        resp = supabase_admin.table("mock_exams").select(col).neq(
            "status", "archived",
        ).execute()
    except Exception:  # noqa: BLE001
        logger.warning("[mock-exam] reserved_test_ids lookup failed for %s", kind)
        return set()
    return {str(r[col]) for r in (resp.data or []) if r.get(col)}


def _sitting_may_open_section(sitting: dict, exam: dict, section: str) -> bool:
    """Is THIS section open to THIS sitting right now?

    Holding a sitting is not the same as being entitled to every paper the exam
    binds. A sequential student who has merely registered could otherwise fetch
    the Reading passages while the room is still on Listening, and a retake
    student assigned only Writing could fetch the Listening test they were never
    given (Codex review, PR #862).

    Three ways in, and only three:
      · the section is ALREADY SUBMITTED — they sat it, reviewing it is the point;
      · RETAKE — the skill is assigned AND they have started it;
      · SEQUENTIAL — the invigilator has opened this exact section.

    A released/reviewed sitting reaches this through the submitted branch, which
    is what keeps "look at my own finished paper" working.
    """
    if sitting.get("assigned_skills") is not None and section not in sitting["assigned_skills"]:
        return False
    col = _SUBMITTED_COL.get(section)
    if not col:
        return False
    if sitting.get(col):
        return True
    # Everything BELOW this line is "not submitted yet", i.e. a paper the student
    # has not earned the right to keep. That needs a LIVE exam, not just a
    # matching field: mig 170 deliberately backfilled archived exams' content and
    # `status` is admin-writable, so an archived or abandoned exam left sitting at
    # active_section='reading' would go on handing out its paper forever (Codex
    # adversarial review, 2026-07-26). A submitted section is unaffected — it
    # returned True above, which is what keeps review working after archiving.
    if (exam.get("status") or "draft") != "published":
        return False
    if is_retake(exam):
        if section not in _sitting_sections(sitting, exam):
            return False
        return bool(sitting.get(f"{section}_started_at"))
    return (exam.get("active_section") or "not_started") == section


def user_may_open_exam_content(user_id, kind: str, test_id) -> bool:
    """May THIS student open a test reserved for mock exams (mig 170)?

    Yes exactly when they hold a sitting on an exam that uses it. The mock
    runner loads Reading/Listening through the ORDINARY student endpoints
    (/pages/reading-exam.html?test_id=…&mock_embed=1), so a blanket 404 on an
    exam_only test would break the exam itself — the very thing the flag exists
    to protect. The sitting IS the entitlement.

    Voided sittings do not count: a cancelled exam grants nothing. Released ones
    DO — a student reviewing their own finished paper is the intended use.

    Fail CLOSED. If the lookup errors we cannot prove the student is entitled,
    and serving a reserved paper to someone who might not be is the failure that
    matters here; the practice library has other content while it recovers.
    """
    col = {"reading": "reading_test_id", "listening": "listening_test_id"}.get(kind)
    if not col or not user_id or not test_id:
        return False
    try:
        exams = {
            e["id"]: e for e in (
                supabase_admin.table("mock_exams").select("*").eq(
                    col, str(test_id),
                ).execute().data or []
            )
        }
        if not exams:
            return False
        rows = supabase_admin.table("mock_exam_sittings").select("*").eq(
            "user_id", str(user_id),
        ).in_("mock_exam_id", list(exams)).neq(
            "status", "void",
        ).execute().data or []
        return any(
            _sitting_may_open_section(r, exams.get(r.get("mock_exam_id")) or {}, kind)
            for r in rows
        )
    except Exception:  # noqa: BLE001
        logger.warning(
            "[mock-exam] exam-content entitlement lookup failed user=%s %s=%s",
            user_id, kind, test_id,
        )
        return False


def admin_available_reading_tests() -> list[dict]:
    """Published reading tests, short papers included, for the create-exam picker.

    Unlike the student browse endpoint (reading_student.list_reading_tests),
    this intentionally does NOT exclude reading_test_ids already reserved by
    another mock exam — a reading test may be reused across multiple mock
    exams (2026-07-12)."""
    res = (
        supabase_admin.table("reading_tests")
        .select(
            "id,test_id,title,module,time_limit_minutes,passage_count,"
            "total_questions,band_target,metadata,is_public,exam_only,"
            "public_practice_enabled,test_type",
        )
        .eq("status", "published")
        .in_("test_type", list(MOCK_READING_TYPES))
        .order("created_at", desc=True)
        .execute()
    )
    return res.data or []


def _fetch_all_ranges(build_query, page_size: int = 500) -> list[dict]:
    """Read every row past PostgREST's 1000-row cap via explicit .range() pages."""
    out: list[dict] = []
    offset = 0
    while True:
        batch = (build_query().range(offset, offset + page_size - 1).execute()).data or []
        out.extend(batch)
        if len(batch) < page_size:
            break
        offset += page_size
    return out


def _admin_speaking_picker_page(part: int, required: int, search: str, limit: int, offset: int) -> dict:
    """List ALL active Speaking topics for a Part with question counts (never hides short ones)."""
    def _topics_query():
        q = (
            supabase_admin.table("topics")
            .select("id, title, part, is_active")
            .eq("part", part)
            .eq("is_active", True)
        )
        if search:
            q = q.ilike("title", f"%{_escape_ilike_literal(search)}%")
        return q.order("title").order("id")

    topic_rows = _fetch_all_ranges(_topics_query)
    topic_ids = [str(r["id"]) for r in topic_rows if r.get("id")]
    counts: dict[str, int] = {}
    if topic_ids:
        for i in range(0, len(topic_ids), 200):
            chunk = topic_ids[i:i + 200]
            q_rows = _fetch_all_ranges(
                lambda c=chunk: supabase_admin.table("topic_questions")
                .select("topic_id, question_text")
                .eq("part", part)
                .eq("is_active", True)
                .in_("topic_id", c)
                .order("id")
            )
            for qr in q_rows:
                if not str(qr.get("question_text") or "").strip():
                    continue
                tid = str(qr.get("topic_id") or "")
                if tid:
                    counts[tid] = counts.get(tid, 0) + 1
    items = []
    for row in topic_rows:
        tid = str(row["id"])
        cnt = counts.get(tid, 0)
        items.append({
            "id": tid,
            "title": str(row.get("title") or "").strip() or "Chủ đề chưa có tên",
            "part": part,
            "active_question_count": cnt,
            "required_question_count": required,
            "eligible": cnt >= required,
        })
    items.sort(key=lambda r: (not r["eligible"], r["title"].lower(), r["id"]))
    return {
        "items": items[offset:offset + limit],
        "total": len(items),
        "limit": limit,
        "offset": offset,
    }


def admin_exam_picker_page(kind: str, search: str, limit: int, offset: int) -> dict:
    """Page the canonical published/active source, before the UI selects it."""
    if kind in _SPEAKING_PART_REQUIREMENTS:
        part, required = _SPEAKING_PART_REQUIREMENTS[kind]
        return _admin_speaking_picker_page(part, required, search, limit, offset)

    from services.pg_search import ilike_or_filter

    if kind == "reading":
        table, columns = "reading_tests", "id,test_id,title,is_public,test_type,passage_count,total_questions"
        search_columns = ["test_id", "title"]
    elif kind == "listening":
        table, columns = "listening_tests", "id,test_id,title,is_public,test_type,full_audio_duration_seconds"
        search_columns = ["test_id", "title"]
    else:
        table, columns = "writing_prompts", "id,title,task_type"
        search_columns = ["title"]

    query = supabase_admin.table(table).select(columns, count="exact")
    if kind == "reading":
        query = query.eq("status", "published").in_("test_type", list(MOCK_READING_TYPES))
    elif kind == "listening":
        query = query.eq("status", "published").in_("test_type", list(MOCK_LISTENING_TYPES)).is_("content_package_id", "null")
    else:
        query = query.eq("is_active", True)
        if kind == "writing-task1":
            query = query.in_("task_type", ["task1_academic", "task1_general"])
        elif kind == "writing-task2":
            query = query.eq("task_type", "task2")
        else:
            query = query.in_("task_type", list(MOCK_WRITING_TYPES))
    if search:
        query = query.or_(ilike_or_filter(search_columns, search))
    if kind == "listening":
        eligible = []
        source_offset = 0
        while True:
            response = (query.order("created_at", desc=True).order("id", desc=True)
                        .range(source_offset, source_offset + 499).execute())
            if response.count is None:
                raise ValueError("Picker count is unavailable")
            modes = _listening_score_modes([row["id"] for row in response.data or []])
            for row in response.data or []:
                if modes[str(row["id"])] != "self_check_only":
                    eligible.append(row)
            source_offset += len(response.data or [])
            if source_offset >= response.count or not response.data:
                break
        return {"items": eligible[offset:offset + limit], "total": len(eligible),
                "limit": limit, "offset": offset}
    response = (
        query.order("created_at", desc=True).order("id", desc=True)
        .range(offset, offset + limit - 1).execute()
    )
    if response.count is None:
        raise ValueError("Picker count is unavailable")
    return {"items": response.data or [], "total": response.count, "limit": limit, "offset": offset}
