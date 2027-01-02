"""services/mock_review_workflow.py — 4-skill mock review queue (Phase 1).

A sitting-level clone of services/instructor_workflow.py. One review row per
sitting (mock_exam_reviews, mig 147); the atomic-claim / deliver lifecycle is
identical, kept in a SEPARATE module so the essay-level flow
(instructor_workflow.py) stays untouched.

Lifecycle for a sitting that reached `all_submitted`:

  1. `create_review(sitting_id, ai_draft)` inserts a mock_exam_reviews row with
     status='queued'. Idempotent — duplicate calls return the existing row
     (the one_review_per_sitting UNIQUE constraint backs this).
  2. Admin claims (`claim`) — atomic UPDATE WHERE status='queued' so concurrent
     claims only succeed once; the loser gets ConflictError.
  3. Admin enters the 4 final skill bands (`save_final_bands`) — the overall is
     computed by band_rounding.overall_from_criteria (the verified 4-arg mean),
     NOT taken from the AI draft. Status → 'reviewed'.
  4. Admin releases (`release_results`) — status='released', release audit
     stamped, AND the sitting is flipped to status='released' + sealed=False.
     That flip is the single moment scores become visible to the student.

final_bands is the source of truth for results; ai_draft is nháp only. Any gap
between them is a free human-vs-AI gold-set data point.
"""

from __future__ import annotations

import hashlib
import json
import logging
import math
from datetime import datetime, timezone
from typing import Callable, Iterable, Optional
from uuid import UUID

from database import supabase_admin
from services.band_rounding import ielts_round, overall_from_criteria
from services.speaking_band_math import compute_speaking_machine_bands

logger = logging.getLogger(__name__)

_SKILLS = ("listening", "reading", "writing", "speaking")
_SKILL_NAMES_VI = {
    "listening": "Nghe",
    "reading": "Đọc",
    "writing": "Viết",
    "speaking": "Nói",
}


def _skills_vi(skills: Iterable[str]) -> str:
    return ", ".join(_SKILL_NAMES_VI.get(s, str(s)) for s in skills)


_MSG_REVIEW_NOT_FOUND = "Không tìm thấy hồ sơ duyệt. Tải lại bảng rồi thử lại."
_MSG_OTHER_ADMIN = "Hồ sơ này do admin khác nhận."
_MSG_NOT_CLAIMED_BY_SELF = "Bạn chưa nhận hồ sơ này. Bấm Nhận bài để chấm rồi lưu lại."
_MSG_SITTING_VOID = "Lượt thi đã bị huỷ."
_MSG_BULK_UNKNOWN_ERROR = "Chưa xử lý được bài này. Tải lại bảng rồi thử lại."

# A promoted Writing essay may only be published (released) once it has been
# graded AND admin-approved — release delivers ONLY a 'reviewed' essay, so
# publishing while it's still pending/grading/graded hands the student a Writing
# band with no deliverable chữa bài (2026-07-14 audit).
_WRITING_RELEASABLE = ("reviewed", "delivered")


# ── Errors ────────────────────────────────────────────────────────────


class MockReviewError(Exception):
    """Base for mock-review-workflow errors."""


class ConflictError(MockReviewError):
    """Atomic claim lost the race (or status didn't allow the transition)."""


class ReviewChangedError(ConflictError):
    """Stale decision_version — another tab/action changed the saved decision."""

    code = "review_changed"
    default_message = "Hồ sơ này vừa được lưu ở một tab khác."

    def __init__(self, message: Optional[str] = None):
        super().__init__(message or self.default_message)


class NotFoundError(MockReviewError):
    """Review row not found."""


class ValidationError(MockReviewError):
    """Final bands incomplete / out of range."""


_SKILL_KEY_MAX_CHARS = 64
_REFUSED_MESSAGE_MAX = 5
_REFUSED_DETAIL_MAX = 10


def _clip_skill_key(key) -> str:
    """A refused key as it may appear in a 422: control characters/newlines
    dropped, at most _SKILL_KEY_MAX_CHARS characters plus '…'."""
    text = "".join(ch for ch in str(key) if ch.isprintable()) or "?"
    if len(text) > _SKILL_KEY_MAX_CHARS:
        text = text[:_SKILL_KEY_MAX_CHARS] + "…"
    return text


class SkillNotInSittingError(ValidationError):
    """A retest flag was ticked for a skill this sitting does not carry.

    `skills` lists the refused keys; the message names them the way the admin
    UI labels them so the console can show it verbatim (PC-J146)."""

    def __init__(self, skills: list):
        refused = list(skills)
        # Unknown keys are client input echoed into a 422 body: clip each one
        # and cap how many are listed so a large payload is not reflected
        # back (PC-J213). Real skills sort first, so they are always shown.
        self.skills = [_clip_skill_key(s) for s in refused[:_REFUSED_DETAIL_MAX]]
        labels = [raw.capitalize() if raw in _SKILLS else clipped
                  for raw, clipped in zip(refused, self.skills[:_REFUSED_MESSAGE_MAX])]
        names = ", ".join(labels)
        if len(refused) > len(labels):
            names += f" và {len(refused) - len(labels)} kỹ năng khác"
        super().__init__(f"Kỹ năng {names} không thuộc lượt thi này.")


# ── Helpers ───────────────────────────────────────────────────────────


def _normalize_bands_for_version(raw) -> dict[str, float]:
    if not isinstance(raw, dict):
        return {}
    out: dict[str, float] = {}
    for k, v in raw.items():
        if v is None or isinstance(v, bool):
            continue
        try:
            num = float(v)
        except (TypeError, ValueError):
            continue
        if math.isfinite(num):
            out[str(k)] = num
    return out


def _normalize_comment_for_version(raw) -> str:
    return raw if isinstance(raw, str) else ""


def _normalize_retest_flags_for_version(raw) -> dict[str, bool]:
    if not isinstance(raw, dict):
        return {}
    return {str(k): True for k, v in sorted(raw.items()) if bool(v)}


def compute_decision_version(review: Optional[dict]) -> str:
    """Hash ONLY the 3 examiner-decision fields: final_bands, examiner_comment_vi,
    retest_flags. Excludes updated_at, required/blankable skills, and drafts so
    background draft syncs or Writing reviews never cause false 409 conflicts."""
    src = review if isinstance(review, dict) else {}
    payload = {
        "final_bands": _normalize_bands_for_version(src.get("final_bands")),
        "examiner_comment_vi": _normalize_comment_for_version(src.get("examiner_comment_vi")),
        "retest_flags": _normalize_retest_flags_for_version(src.get("retest_flags")),
    }
    canonical = json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


_CAS_MAX_ATTEMPTS = 3


def _cas_update_review_json_columns(
    *,
    review_id: Optional[UUID | str] = None,
    sitting_id: Optional[UUID | str] = None,
    select_cols: str,
    build_update: Callable[[dict], Optional[dict]],
    forbid_released: bool = False,
    released_error: str = "Đã công bố — không sửa bài chấm Speaking nữa.",
    not_found_error: Optional[str] = None,
    exhausted_error: Optional[str] = None,
) -> Optional[dict]:
    """Read-merge-write JSON columns on mock_exam_reviews with updated_at CAS.

    Re-reads the review row, calls ``build_update(row)`` to produce the merged
    patch (returning None to abort without writing), and issues UPDATE filtered
    by the exact raw ``updated_at`` string just read. Retries up to
    ``_CAS_MAX_ATTEMPTS`` times when another writer lands in between.
    """
    cols = select_cols if "updated_at" in select_cols else f"{select_cols}, updated_at"
    for attempt in range(_CAS_MAX_ATTEMPTS):
        q = supabase_admin.table("mock_exam_reviews").select(cols)
        if review_id is not None:
            q = q.eq("id", str(review_id))
        elif sitting_id is not None:
            q = q.eq("sitting_id", str(sitting_id))
        else:
            raise ValueError("review_id or sitting_id required")
        rows = q.limit(1).execute().data or []
        if not rows:
            if not_found_error is not None:
                raise NotFoundError(not_found_error)
            return None
        row = rows[0]
        if forbid_released and row.get("status") == "released":
            raise ConflictError(released_error)
        payload = build_update(row)
        if not payload:
            return row
        upd = supabase_admin.table("mock_exam_reviews").update(payload).eq(
            "id", str(row["id"]),
        )
        if forbid_released:
            upd = upd.neq("status", "released")
        read_updated_at = row.get("updated_at")
        if read_updated_at is not None:
            upd = upd.eq("updated_at", read_updated_at)
        resp = upd.execute()
        if resp.data:
            return resp.data[0]
        if forbid_released:
            check = supabase_admin.table("mock_exam_reviews").select("status").eq(
                "id", str(row["id"]),
            ).limit(1).execute().data or []
            if not check:
                if not_found_error is not None:
                    raise NotFoundError(not_found_error)
                return None
            if check[0].get("status") == "released":
                raise ConflictError(released_error)
        logger.info(
            "[mock-review] CAS retry %d/%d review=%s",
            attempt + 1, _CAS_MAX_ATTEMPTS, row.get("id"),
        )
    if exhausted_error is not None:
        raise ConflictError(exhausted_error)
    logger.warning(
        "[mock-review] CAS exhausted (%d attempts) review=%s sitting=%s",
        _CAS_MAX_ATTEMPTS, review_id, sitting_id,
    )
    return None


def _coerce_band(value) -> float:
    """A skill band must be a number in [0, 9]. Raises ValidationError otherwise."""
    try:
        b = float(value)
    except (TypeError, ValueError):
        logger.info("[mock-review] invalid non-numeric band value rejected")
        raise ValidationError("Band phải là một số từ 0 đến 9. Nhập lại rồi lưu.")
    if not (0.0 <= b <= 9.0):
        logger.info("[mock-review] out-of-range band value=%s rejected", b)
        raise ValidationError("Band phải nằm trong khoảng từ 0 đến 9. Nhập lại rồi lưu.")
    return b


def compute_overall(final_bands: dict, skills: tuple = _SKILLS) -> float:
    """Overall = verified mean of the REQUIRED skills, IELTS-rounded.

    `skills` defaults to all four (a full 4-skill mock). An LRW-only exam (no
    speaking component) passes the 3 seated skills, so the admin isn't forced to
    invent a Speaking band. For 4 skills this is exactly overall_from_criteria."""
    if not skills:
        raise ValidationError("Bài thi này không có kỹ năng nào phải chấm.")
    missing = [s for s in skills if final_bands.get(s) is None]
    if missing:
        raise ValidationError(f"Còn thiếu band {_skills_vi(missing)}. Nhập band rồi lưu lại.")
    vals = [_coerce_band(final_bands[s]) for s in skills]
    if len(vals) == 4:
        return overall_from_criteria(*vals)
    return ielts_round(sum(vals) / len(vals))


_BATCH_CHUNK_SIZE = 100
_BATCH_PAGE_SIZE = 1000


def _batch_select_by_ids(
    table: str,
    columns: str,
    id_col: str,
    ids: Iterable,
    *,
    label: str,
) -> Optional[dict[str, dict]]:
    """Load rows for ``ids`` in small chunks and full pages.

    Returns ``{str(row[id_col]): row}`` on success, or ``None`` if reading this
    batch fails (logging exactly ONE warning line so callers fall back to
    per-row reads for only the failed batch; Mục 985 · D-1265).
    """
    unique_ids = sorted({str(v) for v in ids if v})
    if not unique_ids:
        return {}
    out: dict[str, dict] = {}
    try:
        for i in range(0, len(unique_ids), _BATCH_CHUNK_SIZE):
            chunk = unique_ids[i : i + _BATCH_CHUNK_SIZE]
            offset = 0
            while True:
                rows = (
                    supabase_admin.table(table)
                    .select(columns)
                    .in_(id_col, chunk)
                    .range(offset, offset + _BATCH_PAGE_SIZE - 1)
                    .execute()
                ).data or []
                for row in rows:
                    if isinstance(row, dict) and row.get(id_col) is not None:
                        out[str(row[id_col])] = row
                if len(rows) < _BATCH_PAGE_SIZE:
                    break
                offset += _BATCH_PAGE_SIZE
        return out
    except Exception:  # noqa: BLE001 — single-batch fallback keeps semantics unchanged
        logger.warning(
            "[mock-review] bulk %s preload failed; falling back to per-row reads",
            label,
            exc_info=True,
        )
        return None


def _unconvertible_skills_detail(
    sitting_id: UUID | str,
    *,
    exam: Optional[dict] = None,
    sittings_by_id: Optional[dict[str, dict]] = None,
    exams_by_id: Optional[dict[str, dict]] = None,
    listening_by_id: Optional[dict[str, dict]] = None,
    reading_by_id: Optional[dict[str, dict]] = None,
    essay_bands_by_id: Optional[dict[str, Optional[float]]] = None,
    essay_task_types_by_id: Optional[dict[str, str]] = None,
) -> dict[str, str]:
    """Map each blankable skill for *sitting_id* to the reason it may stay blank.

    Reasons:
      - ``"short_paper"``: Listening/Reading paper has no raw/40 band table for
        anyone (reuses ``mock_exam_service.exam_lr_short_paper``). Applies even
        when the student was absent (no attempt row); fails closed when reading
        the question count fails.
      - ``"below_table"``: Attempted Listening/Reading with a score whose
        persisted ``band_estimate`` is None on a non-short paper (e.g. score
        below the published Cambridge table, or GT Reading).
      - ``"custom_writing"``: Exam has 1 Writing task or 2 tasks of the same
        type (no automatic Writing band for anyone).
      - ``"incomplete_writing"``: Full Task 1 + Task 2 exam without both essays
        graded/reviewed.

    An existing attempt row with ``score is None`` is NEVER blankable (missing
    data must keep blocking).
    """
    from services import mock_exam_service

    sid_key = str(sitting_id)
    if sittings_by_id is not None:
        s = sittings_by_id.get(sid_key)
        if not s:
            return {}
    else:
        row = supabase_admin.table("mock_exam_sittings").select(
            "mock_exam_id, listening_attempt_id, reading_attempt_id",
        ).eq("id", sid_key).limit(1).execute()
        if not row.data:
            return {}
        s = row.data[0]
    if exam is None and s.get("mock_exam_id"):
        if exams_by_id is not None:
            exam = exams_by_id.get(str(s["mock_exam_id"]))
        if exam is None:
            e_rows = supabase_admin.table("mock_exams").select(
                _REQUIRED_SKILLS_EXAM_COLS,
            ).eq("id", str(s["mock_exam_id"])).limit(1).execute().data
            exam = e_rows[0] if e_rows else None

    out: dict[str, str] = {}
    for skill, col, table, preloaded in (
        ("listening", "listening_attempt_id", "listening_test_attempts", listening_by_id),
        ("reading",   "reading_attempt_id",   "reading_test_attempts",   reading_by_id),
    ):
        aid = s.get(col)
        if not aid:
            attempt = None
        elif preloaded is not None:
            attempt = preloaded.get(str(aid))
        else:
            a = supabase_admin.table(table).select("score, band_estimate").eq(
                "id", str(aid),
            ).limit(1).execute().data
            attempt = a[0] if a else None
        # An attempt row with no score is NOT "unconvertible" — that is missing
        # data, and silently blanking it would hide a broken attach.
        if attempt and attempt.get("score") is None:
            continue
        # Checked even when the row carries a band: one graded before the exam
        # was treated as raw-score still has it.
        if mock_exam_service.exam_lr_short_paper(exam, skill):
            out[skill] = "short_paper"
        elif attempt and attempt.get("band_estimate") is None:
            out[skill] = "below_table"

    if not _writing_band_derivable(
        sitting_id,
        sittings_by_id=sittings_by_id,
        essay_bands_by_id=essay_bands_by_id,
        essay_task_types_by_id=essay_task_types_by_id,
    ):
        out["writing"] = (
            "custom_writing"
            if mock_exam_service.exam_writing_no_auto_band(exam)
            else "incomplete_writing"
        )
    return out


def _unconvertible_skills(
    sitting_id: UUID | str,
    *,
    sittings_by_id: Optional[dict[str, dict]] = None,
    exams_by_id: Optional[dict[str, dict]] = None,
    listening_by_id: Optional[dict[str, dict]] = None,
    reading_by_id: Optional[dict[str, dict]] = None,
    essay_bands_by_id: Optional[dict[str, Optional[float]]] = None,
    essay_task_types_by_id: Optional[dict[str, str]] = None,
) -> set:
    """Skills whose raw score has NO published band — legitimately blank.

    See ``_unconvertible_skills_detail`` for the exact reasons and rules."""
    return set(_unconvertible_skills_detail(
        sitting_id,
        sittings_by_id=sittings_by_id,
        exams_by_id=exams_by_id,
        listening_by_id=listening_by_id,
        reading_by_id=reading_by_id,
        essay_bands_by_id=essay_bands_by_id,
        essay_task_types_by_id=essay_task_types_by_id,
    ))


def _blind_trial_active() -> bool:
    from services import essay_service as _es
    return bool(_es.is_mock_blind_trial_active())


def _reviewed_essay_statuses(essay_ids: Iterable[str]) -> Optional[dict[str, str]]:
    """Fail-closed status lookup for blind-trial writing checks; None on DB error."""
    ids = sorted({str(eid) for eid in essay_ids if eid})
    if not ids:
        return {}
    try:
        rows = (
            supabase_admin.table("writing_essays")
            .select("id, status")
            .in_("id", ids)
            .is_("deleted_at", "null")
            .execute()
        ).data or []
        return {
            str(r["id"]): str(r.get("status") or "")
            for r in rows
            if isinstance(r, dict) and r.get("id")
        }
    except Exception:  # noqa: BLE001 — fail closed so blind mode never exposes unreviewed AI bands
        logger.warning("[mock-review] writing essay status lookup failed; withholding ai_draft.writing")
        return None


def _both_tasks_reviewed_from_map(
    t1_id: Optional[str],
    t2_id: Optional[str],
    status_by_id: Optional[dict[str, str]],
) -> bool:
    if status_by_id is None or not t1_id or not t2_id:
        return False
    done = ("reviewed", "delivered")
    return (
        status_by_id.get(str(t1_id)) in done
        and status_by_id.get(str(t2_id)) in done
    )


def _remember_raw_score_exams(exams_by_id: Optional[dict[str, dict]]) -> None:
    """Settle the raw-score question once per exam for a bulk run: it costs up
    to three reads and is asked several times per student. An exam that cannot
    be read keeps no answer, so it is asked again per student as before."""
    from services import mock_exam_service

    for exam_id, exam in list((exams_by_id or {}).items()):
        try:
            raw = mock_exam_service.exam_reports_raw_scores(exam, strict=True)
        except Exception:  # noqa: BLE001
            logger.warning("[mock-review] raw-score lookup failed exam=%s", exam_id, exc_info=True)
            continue
        exams_by_id[exam_id] = {**exam, "raw_scores": raw}


def _strip_raw_exam_bands(
    reviews: list[dict],
    *,
    sittings_by_id: Optional[dict[str, dict]] = None,
    exams_by_id: Optional[dict[str, dict]] = None,
) -> list[dict]:
    """Hide Listening/Reading bands of unreleased reviews in a raw-score exam.

    Such bands exist only on papers graded before the rule. Every staff read,
    the bulk sign-off and release go through here, so what the examiner sees is
    what gets published. A released review keeps the bands it was sent with.

    The bulk sign-off passes the rows it already read, so a class costs no
    extra reads per student; a row missing from them is read here."""
    from services import mock_exam_service

    def _has_lr_band(rv: dict) -> bool:
        return any(
            (rv.get("final_bands") or {}).get(k) is not None
            or _draft_band_value((rv.get("ai_draft") or {}).get(k)) is not None
            for k in ("listening", "reading"))

    targets = [rv for rv in reviews if rv.get("status") != "released" and rv.get("sitting_id") and _has_lr_band(rv)]
    if not targets:
        return reviews
    wanted = sorted({str(rv["sitting_id"]) for rv in targets})
    if sittings_by_id is not None and all(sid in sittings_by_id for sid in wanted):
        sittings = [{**sittings_by_id[sid], "id": sid} for sid in wanted]
    else:
        sittings = supabase_admin.table("mock_exam_sittings").select("id, mock_exam_id").in_(
            "id", wanted).execute().data or []
    exam_of = {str(s["id"]): str(s["mock_exam_id"]) for s in sittings if s.get("mock_exam_id")}
    if not exam_of:
        return reviews
    exam_ids = sorted(set(exam_of.values()))
    if exams_by_id is not None and all(eid in exams_by_id for eid in exam_ids):
        exams = [{**exams_by_id[eid], "id": eid} for eid in exam_ids]
    else:
        exams = supabase_admin.table("mock_exams").select(
            "id, listening_test_id, reading_test_id",
        ).in_("id", exam_ids).execute().data or []
    raw = {str(e["id"]) for e in exams if mock_exam_service.exam_reports_raw_scores(e)}
    ids = {id(rv) for rv in targets if exam_of.get(str(rv["sitting_id"])) in raw}
    return [_without_lr_bands(rv) if id(rv) in ids else rv for rv in reviews]


def _without_lr_bands(review: dict) -> dict:
    out = dict(review)
    draft = dict(review.get("ai_draft") or {})
    final = dict(review.get("final_bands") or {})
    for skill in ("listening", "reading"):
        if draft.get(skill) is not None:
            raw = draft[skill].get("raw") if isinstance(draft[skill], dict) else None
            draft[skill] = {"raw": raw, "band": None}
        if final.pop(skill, None) is not None:
            final["overall"] = None  # it averaged a band that is no longer there
    out["ai_draft"] = draft
    if review.get("final_bands") is not None:
        out["final_bands"] = final
    return out


def _strip_unreviewed_writing_drafts(
    reviews: list[dict],
    sittings_by_id: Optional[dict[str, dict]] = None,
) -> list[dict]:
    """Hide unconfirmed ai_draft.writing while blind trial is active and tasks aren't both reviewed."""
    if not reviews or not _blind_trial_active():
        return reviews
    targets = [
        rv for rv in reviews
        if isinstance(rv, dict)
        and isinstance(rv.get("ai_draft"), dict)
        and rv["ai_draft"].get("writing") is not None
        and (rv.get("final_bands") or {}).get("writing") is None
    ]
    if not targets:
        return reviews

    sitting_map: dict[str, dict] = {str(k): v for k, v in (sittings_by_id or {}).items()}
    missing_sids = sorted({
        str(rv["sitting_id"])
        for rv in targets
        if rv.get("sitting_id")
        and (
            str(rv["sitting_id"]) not in sitting_map
            or (
                "essay_task1_id" not in sitting_map[str(rv["sitting_id"])]
                and "essay_task2_id" not in sitting_map[str(rv["sitting_id"])]
            )
        )
    })
    if missing_sids:
        try:
            srows = (
                supabase_admin.table("mock_exam_sittings")
                .select("id, essay_task1_id, essay_task2_id")
                .in_("id", missing_sids)
                .execute()
            ).data or []
            for s in srows:
                if isinstance(s, dict) and s.get("id"):
                    sitting_map[str(s["id"])] = s
        except Exception:  # noqa: BLE001 — fail closed when sitting tasks cannot be read
            logger.warning("[mock-review] sitting lookup failed during blind ai_draft check")

    essay_ids: list[str] = []
    for rv in targets:
        s = sitting_map.get(str(rv.get("sitting_id") or ""))
        if isinstance(s, dict):
            if s.get("essay_task1_id"):
                essay_ids.append(str(s["essay_task1_id"]))
            if s.get("essay_task2_id"):
                essay_ids.append(str(s["essay_task2_id"]))
    status_by_id = _reviewed_essay_statuses(essay_ids) if essay_ids else None

    target_ids = {id(rv) for rv in targets}
    out: list[dict] = []
    for rv in reviews:
        if id(rv) not in target_ids:
            out.append(rv)
            continue
        s = sitting_map.get(str(rv.get("sitting_id") or "")) or {}
        if _both_tasks_reviewed_from_map(s.get("essay_task1_id"), s.get("essay_task2_id"), status_by_id):
            out.append(rv)
            continue
        cleaned = dict(rv)
        cleaned["ai_draft"] = {k: v for k, v in rv["ai_draft"].items() if k != "writing"}
        out.append(cleaned)
    return out


def _writing_band_derivable(
    sitting_id: UUID | str,
    *,
    sittings_by_id: Optional[dict[str, dict]] = None,
    essay_bands_by_id: Optional[dict[str, Optional[float]]] = None,
    essay_task_types_by_id: Optional[dict[str, str]] = None,
) -> bool:
    """True when a Writing band can be COMPUTED for this sitting.

    Mirrors sync_writing_band_for_essay's own precondition exactly — both tasks
    stamped AND both carrying a band — so the form never demands a band the
    system would refuse to compute. Deliberately not "has essays": an essay held
    pending (too short) or admin-skipped carries no band, and that sitting is
    just as underivable as one with no essays at all.
    """
    sid_key = str(sitting_id)
    if sittings_by_id is not None:
        s = sittings_by_id.get(sid_key)
        if not s:
            return False
    else:
        row = supabase_admin.table("mock_exam_sittings").select(
            "essay_task1_id, essay_task2_id",
        ).eq("id", sid_key).limit(1).execute()
        if not row.data:
            return False
        s = row.data[0]
    t1, t2 = s.get("essay_task1_id"), s.get("essay_task2_id")
    if not t1 or not t2:
        return False
    if _blind_trial_active():
        if not _both_tasks_reviewed_from_map(t1, t2, _reviewed_essay_statuses([t1, t2])):
            return False
    bands = essay_bands_by_id if essay_bands_by_id is not None else _essay_bands([t1, t2])
    if bands.get(str(t1)) is None or bands.get(str(t2)) is None:
        return False
    first, second = _essays_are_task1(str(t1), str(t2), task_types_by_id=essay_task_types_by_id)
    return first != second


def _writing_band_is_examiners(
    sitting_id: UUID | str,
    *,
    sittings_by_id: Optional[dict[str, dict]] = None,
    exams_by_id: Optional[dict[str, dict]] = None,
    essay_bands_by_id: Optional[dict[str, Optional[float]]] = None,
    essay_task_types_by_id: Optional[dict[str, str]] = None,
) -> bool:
    """True when every Writing task the exam set carries a band, yet no formula
    joins them: the exam set one task, or two of the same type.

    The examiner enters that band, or leaves it blank on purpose, on the
    learner's own page. The bulk action cannot make that choice for them."""
    from services import mock_exam_service  # local import avoids import-order coupling

    sid_key = str(sitting_id)
    if sittings_by_id is not None:
        s = sittings_by_id.get(sid_key)
        if not s:
            return False
    else:
        row = supabase_admin.table("mock_exam_sittings").select(
            "mock_exam_id, essay_task1_id, essay_task2_id",
        ).eq("id", sid_key).limit(1).execute()
        if not row.data:
            return False
        s = row.data[0]
    essays = [str(e) for e in (s.get("essay_task1_id"), s.get("essay_task2_id")) if e]
    if not essays:
        return False
    if len(essays) == 1:
        exam_row = exams_by_id.get(str(s.get("mock_exam_id"))) if (exams_by_id is not None and s.get("mock_exam_id")) else None
        if exam_row is None:
            exam_data = supabase_admin.table("mock_exams").select(
                "writing_task1_prompt_id, writing_task2_prompt_id",
            ).eq("id", str(s.get("mock_exam_id"))).limit(1).execute().data
            exam_row = exam_data[0] if exam_data else None
        # Two tasks set, one handed in: the band stays blank, as before.
        if not exam_row or len(mock_exam_service.writing_tasks_set(exam_row)) != 1:
            return False
    if _blind_trial_active():
        status_by_id = _reviewed_essay_statuses(essays)
        if status_by_id is None or any(
                status_by_id.get(e) not in ("reviewed", "delivered") for e in essays):
            return False
    bands = essay_bands_by_id if essay_bands_by_id is not None else _essay_bands(essays)
    if any(bands.get(e) is None for e in essays):
        return False
    if len(essays) == 1:
        return True
    first, second = _essays_are_task1(*essays, task_types_by_id=essay_task_types_by_id)
    return first == second


def _required_skills(
    sitting_id: UUID | str,
    *,
    sittings_by_id: Optional[dict[str, dict]] = None,
    exams_by_id: Optional[dict[str, dict]] = None,
) -> tuple:
    """The skills the admin must band for this sitting.

    Listening/Reading are required only when the exam actually configures a
    test for them (mirrors mock_exam_service._configured_sections — a
    Reading+Writing-only exam must not force the reviewer to invent a
    Listening band). Writing is always required. Speaking is required only
    when the exam defines a speaking component (mirrors the sitting-side
    reconciliation)."""
    sid_key = str(sitting_id)
    if sittings_by_id is not None:
        sitting = sittings_by_id.get(sid_key)
        if not sitting:
            return _SKILLS
    else:
        s = supabase_admin.table("mock_exam_sittings").select(
            "mock_exam_id, assigned_skills, writing_not_applicable_at",
        ).eq("id", sid_key).limit(1).execute()
        if not s.data:
            return _SKILLS
        sitting = s.data[0]
    exam_id = sitting.get("mock_exam_id")
    if exams_by_id is not None:
        exam = exams_by_id.get(str(exam_id))
        if not exam:
            return _SKILLS
        return _required_skills_for(exam, sitting)
    e = supabase_admin.table("mock_exams").select(
        _REQUIRED_SKILLS_EXAM_COLS,
    ).eq("id", str(exam_id)).limit(1).execute()
    if not e.data:
        return _SKILLS
    return _required_skills_for(e.data[0], sitting)


_REQUIRED_SKILLS_EXAM_COLS = (
    "exam_mode, speaking_topic_set, listening_test_id, reading_test_id, "
    "is_open, active_section, writing_started_at, "
    "writing_task1_prompt_id, writing_task2_prompt_id"
)


def _required_skills_for(exam: dict, sitting: dict) -> tuple:
    """_required_skills' rule over already-loaded rows — lets roster() apply it
    to a whole class with one exam read instead of two queries per sitting."""
    from services import mock_exam_service  # local import avoids import-order coupling

    # Retake: the reviewer bands ONLY the skills THIS student was assigned (the
    # sitting's snapshot), not the exam's full config — a writing-only retake on
    # a full mock must not force Listening/Reading/Speaking bands with no work,
    # which would make the retake result impossible to save/release.
    if sitting.get("assigned_skills") is not None or mock_exam_service.is_retake(exam):
        assigned = set(sitting.get("assigned_skills") or [])
        skills = tuple(s for s in _SKILLS if s in assigned)   # order-stable
    else:
        skills = tuple(mock_exam_service._configured_sections(exam))  # ('listening'?, 'reading'?, 'writing')
        if exam.get("speaking_topic_set"):
            skills = skills + ("speaking",)
    if sitting.get("writing_not_applicable_at"):
        # MOCKLRONLY-0104: this sitting alone took no Writing — the reviewer
        # bands only what was set; every other sitting keeps Writing required.
        skills = tuple(s for s in skills if s != "writing")
    return skills


def _live_assessed_extra_skills(review: dict, required: tuple) -> tuple:
    """Skills assessed live even though the exam definition did not run them.

    Some classroom full tests run Speaking directly with a teacher, outside the
    platform's ``speaking_topic_set``.  ``save_speaking_assessment`` stamps that
    canonical assessment into ``ai_draft`` and ``per_skill_notes``.  Those
    stamps are the permission boundary: without either one, an unconfigured
    skill remains outside the review and stale clients cannot invent it.
    """
    draft = review.get("ai_draft") or {}
    notes = review.get("per_skill_notes") or {}
    return tuple(
        skill for skill in _SKILLS
        if skill not in required
        and (draft.get(skill) is not None or notes.get(skill) is not None)
    )


def _retest_skills(review: dict, required: tuple) -> tuple:
    """The skills a review may carry a 'cần test lại' flag for: the sitting's
    required skills plus any canonically live-assessed extra (#1849).  The
    single rule behind both the roster's ``retest_skills`` and the write path
    of set_retest_flags_for_sitting, so the UI never offers a box the backend
    would refuse.  Order-stable by _SKILLS."""
    allowed = set(required) | set(_live_assessed_extra_skills(review, required))
    return tuple(s for s in _SKILLS if s in allowed)


def _refused_retest_skills(retest_flags: dict, allowed) -> list:
    """The ticked (truthy) retest flags a write must refuse: a known skill
    outside ``allowed``, then any unknown key.  An untick (false) is never
    refused — the console posts all four keys.  One rule for the roster
    (set_retest_flags_for_sitting) and the final-band save (PC-J213)."""
    refused = [s for s in _SKILLS if s not in allowed and retest_flags.get(s)]
    refused += [s for s, v in retest_flags.items() if s not in _SKILLS and v]
    return refused


# ── Workflow ──────────────────────────────────────────────────────────


def create_review(sitting_id: UUID, ai_draft: Optional[dict] = None) -> dict:
    """Insert a queued review row for a sitting. Idempotent.

    If a row already exists (one_review_per_sitting), return it unchanged —
    this makes the all_submitted → create_review hook safe to retry.
    """
    existing = supabase_admin.table("mock_exam_reviews").select("*").eq(
        "sitting_id", str(sitting_id),
    ).limit(1).execute()
    if existing.data:
        logger.info(
            "[mock-review] sitting=%s already has review id=%s status=%s "
            "— idempotent return",
            sitting_id, existing.data[0]["id"], existing.data[0]["status"],
        )
        return existing.data[0]

    inserted = supabase_admin.table("mock_exam_reviews").insert({
        "sitting_id": str(sitting_id),
        "status":     "queued",
        "ai_draft":   ai_draft or {},
    }).execute()
    if not inserted.data:
        raise MockReviewError(f"Insert returned no row for sitting_id={sitting_id}")
    logger.info(
        "[mock-review] created review id=%s for sitting=%s",
        inserted.data[0]["id"], sitting_id,
    )
    return inserted.data[0]


def _claim_refusal_message(cur: dict, admin_id: UUID | str) -> str:
    st = cur.get("status")
    holder = cur.get("claimed_by")
    if st == "void":
        return _MSG_SITTING_VOID
    if st == "claimed":
        if holder is not None and str(holder) == str(admin_id):
            return "Bạn đã nhận hồ sơ này rồi. Tải lại bảng để chấm tiếp."
        return _MSG_OTHER_ADMIN
    return "Hồ sơ này không còn chờ nhận. Tải lại bảng để xem."


def _ownership_refusal_message(cur: dict, admin_id: UUID | str) -> str:
    st = cur.get("status")
    holder = cur.get("claimed_by")
    if st == "void":
        return _MSG_SITTING_VOID
    if st == "queued" or holder is None:
        return _MSG_NOT_CLAIMED_BY_SELF
    if str(holder) != str(admin_id):
        return _MSG_OTHER_ADMIN
    return _MSG_NOT_CLAIMED_BY_SELF


def _save_status_refusal_message(status: Optional[str]) -> str:
    if status == "void":
        return _MSG_SITTING_VOID
    return "Hồ sơ không ở trạng thái cho phép lưu band. Tải lại bảng rồi thử lại."


def claim(review_id: UUID, admin_id: UUID) -> dict:
    """Atomically lock a queued review for `admin_id`.

    The Postgres UPDATE ... WHERE status='queued' is the lock: two concurrent
    callers both issue the UPDATE, only the first matches a row; the loser sees
    zero rows and raises ConflictError. Same contract as instructor_workflow.
    """
    response = supabase_admin.table("mock_exam_reviews").update({
        "status":     "claimed",
        "claimed_by": str(admin_id),
        "claimed_at": _now_iso(),
    }).eq("id", str(review_id)).eq("status", "queued").execute()

    if not response.data:
        existing = supabase_admin.table("mock_exam_reviews").select(
            "id, status, claimed_by",
        ).eq("id", str(review_id)).limit(1).execute()
        if not existing.data:
            logger.info("[mock-review] claim refused: review=%s not found (admin=%s)", review_id, admin_id)
            raise NotFoundError(_MSG_REVIEW_NOT_FOUND)
        cur = existing.data[0]
        logger.info(
            "[mock-review] claim refused: review=%s status=%s holder=%s admin=%s",
            review_id, cur.get("status"), cur.get("claimed_by"), admin_id,
        )
        raise ConflictError(_claim_refusal_message(cur, admin_id))
    # Mirror the claim onto the sitting so the student-facing status reflects
    # "under review" (the sitting status machine, mig 146).
    review = response.data[0]
    supabase_admin.table("mock_exam_sittings").update({
        "status": "under_review",
    }).eq("id", str(review["sitting_id"])).eq("status", "all_submitted").execute()
    logger.info("[mock-review] claimed review=%s by admin=%s", review_id, admin_id)
    return review


def release(review_id: UUID, admin_id: UUID) -> dict:
    """Return a claimed review to the queue (only the claimant may release)."""
    response = supabase_admin.table("mock_exam_reviews").update({
        "status":     "queued",
        "claimed_by": None,
        "claimed_at": None,
    }).eq("id", str(review_id)).eq("claimed_by", str(admin_id)).eq("status", "claimed").execute()
    if not response.data:
        existing = supabase_admin.table("mock_exam_reviews").select(
            "id, status, claimed_by",
        ).eq("id", str(review_id)).limit(1).execute()
        if not existing.data:
            logger.info("[mock-review] release-claim refused: review=%s not found (admin=%s)", review_id, admin_id)
            raise NotFoundError(_MSG_REVIEW_NOT_FOUND)
        cur = existing.data[0]
        logger.info(
            "[mock-review] release-claim refused: review=%s status=%s holder=%s admin=%s",
            review_id, cur.get("status"), cur.get("claimed_by"), admin_id,
        )
        st = cur.get("status")
        if st == "void":
            raise PermissionError(_MSG_SITTING_VOID)
        if st == "released":
            raise PermissionError("Kết quả đã công bố nên không đổi được nữa.")
        if st == "queued":
            raise PermissionError("Hồ sơ đang ở hàng chờ, chưa cần bỏ nhận. Tải lại bảng để xem.")
        if cur.get("claimed_by") is not None and str(cur.get("claimed_by")) != str(admin_id):
            raise PermissionError(_MSG_OTHER_ADMIN)
        raise PermissionError("Hồ sơ không còn ở trạng thái đang nhận. Tải lại bảng để xem.")
    supabase_admin.table("mock_exam_sittings").update({
        "status": "all_submitted",
    }).eq("id", str(response.data[0]["sitting_id"])).eq(
        "status", "under_review",
    ).execute()
    logger.info("[mock-review] released review=%s by admin=%s", review_id, admin_id)
    return response.data[0]


def save_speaking_assessment(review_id: UUID, admin_id: UUID, payload: dict) -> dict:
    """Nhập/sửa bài chấm Speaking TRỰC TIẾP cho một review — đường nhập bằng
    form console, thay cho script import docx. Ghi đúng hai chỗ mà cả luồng
    duyệt lẫn TRF đang đọc: per_skill_notes.speaking (khối render cho học
    viên) + ai_draft.speaking = {band} (ô điền sẵn; save_final_bands coi đây
    là giấy phép nhận band ngoài required). Từ chối sau công bố."""
    computed: dict = {}

    def _build(review: dict) -> dict:
        if "overall" not in computed:
            bands = {k: _coerce_band((payload.get("bands") or {}).get(k))
                     for k in ("fc", "lr", "gra", "p")}
            overall = ielts_round(sum(bands.values()) / 4.0)
            computed["overall"] = overall
            computed["spk"] = {
                "meta":     payload.get("meta") or {},
                "intro":    (payload.get("intro") or "").strip(),
                "bands":    {**bands, "overall": overall},
                "metrics":  payload.get("metrics") or [],
                "sections": [sec for sec in (payload.get("sections") or [])
                             if (sec.get("body") or sec.get("advice"))],
            }
        notes = dict(review.get("per_skill_notes") or {})
        notes["speaking"] = computed["spk"]
        draft = dict(review.get("ai_draft") or {})
        draft["speaking"] = {"band": computed["overall"]}
        return {"per_skill_notes": notes, "ai_draft": draft}

    _cas_update_review_json_columns(
        review_id=review_id,
        select_cols="id, status, per_skill_notes, ai_draft, updated_at",
        build_update=_build,
        forbid_released=True,
        released_error="Đã công bố — không sửa bài chấm Speaking nữa.",
        not_found_error=_MSG_REVIEW_NOT_FOUND,
        exhausted_error="Hồ sơ vừa thay đổi liên tục khi đang lưu. Tải lại hồ sơ rồi thử lại.",
    )
    overall = computed["overall"]
    logger.info("[mock-review] speaking assessment saved review=%s by=%s overall=%s",
                review_id, admin_id, overall)
    return {"review_id": str(review_id), "overall": overall}


def _save_final_bands_once(
    review: dict,
    review_id: UUID,
    admin_id: UUID,
    final_bands: dict,
    examiner_comment_vi: Optional[str],
    per_skill_notes: Optional[dict],
    retest_flags: Optional[dict],
    decision_version: Optional[str],
    *,
    sittings_by_id: Optional[dict[str, dict]] = None,
    exams_by_id: Optional[dict[str, dict]] = None,
    listening_by_id: Optional[dict[str, dict]] = None,
    reading_by_id: Optional[dict[str, dict]] = None,
    essay_bands_by_id: Optional[dict[str, Optional[float]]] = None,
    essay_task_types_by_id: Optional[dict[str, str]] = None,
) -> Optional[dict]:
    """Validate and attempt one conditional UPDATE for save_final_bands.
    Returns the updated (or idempotently matched) review row, or None on 0-row CAS miss."""
    if decision_version is not None:
        if review.get("claimed_by") != str(admin_id):
            logger.info(
                "[mock-review] save_final_bands refused ownership review=%s status=%s holder=%s admin=%s",
                review_id, review.get("status"), review.get("claimed_by"), admin_id,
            )
            raise PermissionError(_ownership_refusal_message(review, admin_id))
    if review["status"] == "released":
        # Results are already published — a stale admin tab must not silently
        # rewrite the released bands (which would change what the student sees
        # with no new release audit).
        logger.info("[mock-review] save_final_bands refused released review=%s admin=%s", review_id, admin_id)
        raise ConflictError(
            "Đã công bố — không thể sửa band. "
            "Kết quả đã công bố nên không đổi được nữa."
        )
    if decision_version is not None and review.get("status") not in ("claimed", "reviewed"):
        logger.info("[mock-review] save_final_bands refused status review=%s status=%s admin=%s", review_id, review.get("status"), admin_id)
        raise ConflictError(_save_status_refusal_message(review.get("status")))
    if sittings_by_id is not None or exams_by_id is not None:
        skills = _required_skills(
            review["sitting_id"],
            sittings_by_id=sittings_by_id,
            exams_by_id=exams_by_id,
        )
    else:
        skills = _required_skills(review["sitting_id"])
    # A skill whose raw score falls below the published Cambridge table has NO
    # band — demanding one would make the examiner invent a number. Those may be
    # left blank; the overall then goes blank too rather than being averaged over
    # a hole. Every other blank is still an error: Writing/Speaking are the
    # examiner's own judgement, so a gap there is a forgotten entry, not a
    # missing table row (2026-07-15).
    if any(
        m is not None
        for m in (sittings_by_id, exams_by_id, listening_by_id, reading_by_id, essay_bands_by_id, essay_task_types_by_id)
    ):
        blankable_reasons = _unconvertible_skills_detail(
            review["sitting_id"],
            sittings_by_id=sittings_by_id,
            exams_by_id=exams_by_id,
            listening_by_id=listening_by_id,
            reading_by_id=reading_by_id,
            essay_bands_by_id=essay_bands_by_id,
            essay_task_types_by_id=essay_task_types_by_id,
        )
    else:
        blankable_reasons = _unconvertible_skills_detail(review["sitting_id"])
    blankable = set(blankable_reasons)
    raw_only = [s for s in ("listening", "reading")
                if blankable_reasons.get(s) == "short_paper" and final_bands.get(s) is not None]
    if raw_only:
        raise ValidationError(
            "Kỳ này báo điểm thô, không nhập band cho: " + ", ".join(raw_only))
    missing = [s for s in skills if final_bands.get(s) is None]
    forgotten = [s for s in missing if s not in blankable]
    if forgotten:
        raise ValidationError(f"Còn thiếu band {_skills_vi(forgotten)}. Nhập band rồi lưu lại.")

    # Speaking assessed LIVE with a teacher is a real band even when the exam
    # has no speaking_topic_set (C2-FINAL-20260726: 13/14 sat a live speaking
    # test; the 14th did not, so making speaking *required* would block that
    # one review from ever saving). Required skills stay required; an extra
    # band the examiner chose to enter is accepted and counted — dropping it
    # silently is how a signed-off band vanishes from the student's TRF.
    # ...but ONLY for a skill this review carries a live assessment for (the
    # import stamps ai_draft/per_skill_notes). Without that gate a stale tab
    # could post Listening/Reading bands onto a writing-only retake; and once
    # a live assessment exists, leaving its band blank would release a
    # 3-skill overall while the TRF shows full Speaking feedback (Codex, #872).
    live_extras = _live_assessed_extra_skills(review, skills)
    bogus = [s for s in _SKILLS if s not in skills and s not in live_extras
             and final_bands.get(s) is not None]
    if bogus:
        raise ValidationError(
            f"Kỹ năng {_skills_vi(bogus)} không thuộc lượt thi này. Tải lại hồ sơ rồi lưu lại.")
    forgotten_live = [s for s in live_extras if final_bands.get(s) is None]
    if forgotten_live:
        raise ValidationError(
            f"Còn thiếu band {_skills_vi(forgotten_live)}. Bài này đã chấm trực tiếp nên cần nhập band rồi lưu lại.")
    banded = tuple(skills) + live_extras
    stored = {
        s: _coerce_band(final_bands[s]) for s in banded if final_bands.get(s) is not None
    }
    # Overall is the mean of every skill that HAS a band (required + entered
    # extras) — with a required one absent there is no honest mean, so it is
    # blank, not a partial average dressed up as a total.
    overall = None if missing else compute_overall(final_bands, banded)
    stored["overall"] = overall
    if retest_flags is not None:
        refused = _refused_retest_skills(retest_flags, banded)
        if refused:
            raise SkillNotInSittingError(refused)

    next_flags = (
        {s: bool(retest_flags.get(s)) for s in banded if s in retest_flags}
        if retest_flags is not None
        else None
    )
    if decision_version is not None:
        current_version = compute_decision_version(review)
        if current_version != decision_version:
            # Idempotent retry after lost response: identical content already saved as reviewed -> 200.
            effective_comment = (
                examiner_comment_vi if examiner_comment_vi is not None else review.get("examiner_comment_vi")
            )
            effective_flags = next_flags if next_flags is not None else review.get("retest_flags")
            submitted_version = compute_decision_version({
                "final_bands": stored,
                "examiner_comment_vi": effective_comment,
                "retest_flags": effective_flags,
            })
            if review.get("status") == "reviewed" and submitted_version == current_version:
                logger.info("[mock-review] idempotent save_final_bands retry review=%s", review_id)
                return review
            raise ReviewChangedError("Hồ sơ này vừa được lưu ở một tab khác.")

    update: dict = {
        "status":      "reviewed",
        "final_bands": stored,
    }
    if examiner_comment_vi is not None:
        update["examiner_comment_vi"] = examiner_comment_vi
    if per_skill_notes is not None:
        update["per_skill_notes"] = per_skill_notes
    if next_flags is not None:
        update["retest_flags"] = next_flags

    q = supabase_admin.table("mock_exam_reviews").update(update).eq(
        "id", str(review_id),
    ).eq("claimed_by", str(admin_id)).in_("status", ["claimed", "reviewed"])
    read_updated_at = review.get("updated_at")
    if decision_version is not None and read_updated_at is not None:
        q = q.eq("updated_at", read_updated_at)
    response = q.execute()
    if not response.data:
        return None
    # Sync the sitting-level needs_retest flag (mig 153) UP from the final
    # per-skill decision — but only ever SET it true, never clear it here. The
    # review form always posts a full retest_flags object (unchecked boxes =
    # false), so clearing on "no skill flagged" would silently wipe an EARLIER
    # early-toggle retake decision the admin never revoked. Clearing is the
    # explicit /sittings/{id}/retest toggle's job alone.
    if next_flags is not None and any(next_flags.values()):
        supabase_admin.table("mock_exam_sittings").update({
            "needs_retest": True,
        }).eq("id", str(response.data[0]["sitting_id"])).execute()

    logger.info(
        "[mock-review] saved final bands review=%s overall=%s", review_id, overall,
    )
    return response.data[0]


def save_final_bands(
    review_id: UUID,
    admin_id: UUID,
    final_bands: dict,
    examiner_comment_vi: Optional[str] = None,
    per_skill_notes: Optional[dict] = None,
    retest_flags: Optional[dict] = None,
    decision_version: Optional[str] = None,
    *,
    review: Optional[dict] = None,
    sittings_by_id: Optional[dict[str, dict]] = None,
    exams_by_id: Optional[dict[str, dict]] = None,
    listening_by_id: Optional[dict[str, dict]] = None,
    reading_by_id: Optional[dict[str, dict]] = None,
    essay_bands_by_id: Optional[dict[str, Optional[float]]] = None,
    essay_task_types_by_id: Optional[dict[str, str]] = None,
) -> dict:
    """Persist the admin's 4 skill bands + computed overall. Status → 'reviewed'.

    The overall is ALWAYS recomputed here (verified mean), never trusted from
    the client — same posture as writing overall bands. Required skills come from
    the exam config (Speaking optional for LRW-only exams). Auth: only the
    current claimant may save, from 'claimed' or 'reviewed' only (filters inside
    the UPDATE, so a concurrent release cannot be overwritten).

    When ``decision_version`` is provided, checks the hash of (final_bands,
    examiner_comment_vi, retest_flags) and guards the UPDATE with the exact raw
    ``updated_at`` string just read, retrying up to 3 times on 0-row CAS misses.
    Omitting ``decision_version`` preserves the legacy single-pass behavior.
    """
    max_attempts = _CAS_MAX_ATTEMPTS if decision_version is not None else 1
    for attempt in range(max_attempts):
        cur_review = review if (attempt == 0 and review is not None) else get_review(review_id)
        if not cur_review:
            logger.info("[mock-review] save_final_bands refused: review=%s not found (admin=%s)", review_id, admin_id)
            raise NotFoundError(_MSG_REVIEW_NOT_FOUND)
        saved = _save_final_bands_once(
            cur_review, review_id, admin_id, final_bands,
            examiner_comment_vi, per_skill_notes, retest_flags, decision_version,
            sittings_by_id=sittings_by_id,
            exams_by_id=exams_by_id,
            listening_by_id=listening_by_id,
            reading_by_id=reading_by_id,
            essay_bands_by_id=essay_bands_by_id,
            essay_task_types_by_id=essay_task_types_by_id,
        )
        if saved is not None:
            return saved
        if decision_version is None:
            existing = supabase_admin.table("mock_exam_reviews").select(
                "id, status, claimed_by",
            ).eq("id", str(review_id)).limit(1).execute()
            if not existing.data:
                logger.info("[mock-review] save_final_bands post-check: review=%s not found (admin=%s)", review_id, admin_id)
                raise NotFoundError(_MSG_REVIEW_NOT_FOUND)
            cur = existing.data[0]
            if cur.get("claimed_by") != str(admin_id):
                logger.info(
                    "[mock-review] save_final_bands post-check ownership review=%s status=%s holder=%s admin=%s",
                    review_id, cur.get("status"), cur.get("claimed_by"), admin_id,
                )
                raise PermissionError(_ownership_refusal_message(cur, admin_id))
            logger.info(
                "[mock-review] save_final_bands post-check status review=%s status=%s admin=%s",
                review_id, cur.get("status"), admin_id,
            )
            if cur.get("status") == "released":
                raise ConflictError("Đã công bố — không thể sửa band. Kết quả đã công bố nên không đổi được nữa.")
            raise ConflictError(_save_status_refusal_message(cur.get("status")))
        logger.info(
            "[mock-review] save_final_bands CAS retry %d/%d review=%s",
            attempt + 1, max_attempts, review_id,
        )
    raise ReviewChangedError("Hồ sơ vừa thay đổi liên tục khi đang lưu. Tải lại hồ sơ rồi thử lại.")


_STATUS_VI = {
    "queued":   "chưa nhận",
    "claimed":  "đã nhận",
    "edited":   "đang sửa",
    "reviewed": "đã duyệt",
    "released": "đã công bố",
}


def _draft_final_bands(review: dict) -> dict:
    """The bands the review console would pre-fill, derived server-side.

    Mirrors the console's rule exactly (initialBandDraft in frontend/lib/admin-mock-reviews-model.mjs): a
    saved final band wins, else the ai_draft suggestion. NOTHING here is
    invented — assemble_ai_draft fills Listening/Reading from the attempt's
    band_estimate (the published Cambridge table; arithmetic, not judgement) and
    sync_writing_band_for_essay rolls Writing up from the two essays an admin
    already graded AND reviewed.

    Speaking has no draft source at all, so a Speaking exam yields no band here
    and lands in `skipped` — it is never signed off with a number nobody chose.
    """
    draft = review.get("ai_draft") or {}
    fb = review.get("final_bands") or {}
    out: dict = {}
    for s in _SKILLS:
        if fb.get(s) is not None:
            out[s] = fb[s]          # an examiner's own entry is never overwritten
            continue
        v = draft.get(s)
        band = v.get("band") if isinstance(v, dict) else v
        if band is not None:
            out[s] = band
    return out


def bulk_claim_sittings(sitting_ids: Iterable, admin_id: UUID | str) -> dict:
    """Nhận many reviews at once, so a class isn't claimed one row at a time.

    The gate is unchanged — this only loops claim(), whose atomic
    UPDATE ... WHERE status='queued' remains the lock. A row another admin holds
    lands in `skipped`; nothing is stolen and no status is forced.

    Returns {claimed: [sitting_id], skipped: [{sitting_id, reason}]} — callers
    must show `skipped`, never just the count (same contract as
    bulk_release_sittings).
    """
    claimed: list = []
    skipped: list = []
    for sid in sitting_ids:
        sid = str(sid)
        try:
            review = get_review_for_sitting(sid)
            if not review:
                skipped.append({"sitting_id": sid, "reason": "Chưa có hồ sơ duyệt."})
                continue
            st = review.get("status")
            if st == "void":
                skipped.append({"sitting_id": sid, "reason": _MSG_SITTING_VOID})
                continue
            if st != "queued":
                # Pre-checked for a readable reason only; claim()'s WHERE clause
                # is still the gate (same posture as bulk_release's 'released'
                # check just below).
                holder = review.get("claimed_by")
                skipped.append({
                    "sitting_id": sid,
                    "reason": ("Admin khác đã nhận." if holder and str(holder) != str(admin_id)
                               else "Đã nhận trước đó (%s)." % _STATUS_VI.get(st, st)),
                })
                continue
            claim(review["id"], admin_id)
            claimed.append(sid)
        except ConflictError as e:
            skipped.append({"sitting_id": sid, "reason": str(e)})
        except NotFoundError as e:
            skipped.append({"sitting_id": sid, "reason": str(e)})
        except Exception:  # noqa: BLE001 — one bad sitting must not sink the batch
            logger.exception("[mock-review] bulk claim failed sitting=%s", sid)
            skipped.append({"sitting_id": sid, "reason": _MSG_BULK_UNKNOWN_ERROR})
    logger.info(
        "[mock-review] bulk claim by=%s claimed=%d skipped=%d",
        admin_id, len(claimed), len(skipped),
    )
    return {"claimed": claimed, "skipped": skipped}


_BULK_SITTING_COLS = (
    "id, mock_exam_id, assigned_skills, writing_not_applicable_at, "
    "listening_attempt_id, reading_attempt_id, essay_task1_id, essay_task2_id, "
    "writing_submission, needs_retest"
)


def _sitting_now(sitting_id: str) -> Optional[dict]:
    rows = supabase_admin.table("mock_exam_sittings").select(
        _BULK_SITTING_COLS,
    ).eq("id", sitting_id).limit(1).execute().data
    return rows[0] if rows else None


def _refresh_blank_skill_maps(maps: dict, sitting: dict, blank: Iterable[str]) -> dict:
    """*maps* with this student's rows read again for each skill left without a band.

    A blank is only allowed on what the attempt or essay says NOW: a paper graded
    after the preload must stop the sign-off, not be saved as "no band". A map that
    is ``None`` (its preload failed) stays so: the rule then reads that table itself."""
    out = dict(maps)
    for skill, key, table in (
        ("listening", "listening_by_id", "listening_test_attempts"),
        ("reading", "reading_by_id", "reading_test_attempts"),
    ):
        if skill in blank and maps[key] is not None:
            out[key] = _batch_select_by_ids(
                table, "id, score, band_estimate", "id",
                [sitting.get(f"{skill}_attempt_id")], label=f"{skill} attempt again")
    if "writing" in blank:
        essay_ids = [sitting.get("essay_task1_id"), sitting.get("essay_task2_id")]
        if maps["essay_bands_by_id"] is not None:
            rows = _batch_select_by_ids(
                "writing_feedback_current", "essay_id, overall_band_score", "essay_id",
                essay_ids, label="writing essay bands again")
            out["essay_bands_by_id"] = (
                None if rows is None
                else {eid: row.get("overall_band_score") for eid, row in rows.items()})
        known = maps["essay_task_types_by_id"]
        if known is None or any(eid and str(eid) not in known for eid in essay_ids):
            out["essay_task_types_by_id"] = None   # an essay the preload never saw
    return out


def bulk_save_final_bands(sitting_ids: Iterable, admin_id: UUID | str) -> dict:
    """Chốt band for many claimed reviews from the values the console would
    pre-fill — the admin stops opening 13 rows to confirm 13 computed numbers.

    Mục 985 · D-1265:
      - Batch-preload reference rows ONCE (sittings, exams, L/R attempts, current
        writing essay bands) in small chunks and full pages. What can change while
        the batch runs is only trusted from the preload when it cannot alter the
        outcome: the sitting is read again per student, and so is every score or
        essay band that would let a skill be saved blank.
      - Still read each student's review row FRESH immediately before writing,
        compute suggested bands from that fresh row, and pass that exact row
        into save_final_bands so each student costs 1 review read + 1 sitting
        read + 1 read of Writing approval + 1 guarded update (no stale batch
        review overwriting concurrent admin edits, no sign-off of an essay handed
        in or reopened for grading meanwhile).
      - If any batch preload fails, log ONE warning and fall back to per-row
        reads ONLY for that failed table.

    Deliberately does NOT touch retest_flags or examiner_comment_vi: both are
    per-student judgement, and passing None leaves whatever the admin set.

    Returns {saved: [sitting_id], skipped: [{sitting_id, reason}]}.
    """
    sids = [str(s) for s in sitting_ids]
    sittings_by_id = _batch_select_by_ids(
        "mock_exam_sittings",
        _BULK_SITTING_COLS,
        "id",
        sids,
        label="sittings",
    )
    exams_by_id: Optional[dict[str, dict]] = None
    listening_by_id: Optional[dict[str, dict]] = None
    reading_by_id: Optional[dict[str, dict]] = None
    essay_bands_by_id: Optional[dict[str, Optional[float]]] = None
    if sittings_by_id is not None:
        exams_by_id = _batch_select_by_ids(
            "mock_exams",
            f"id, {_REQUIRED_SKILLS_EXAM_COLS}",
            "id",
            (s.get("mock_exam_id") for s in sittings_by_id.values()),
            label="exams",
        )
        _remember_raw_score_exams(exams_by_id)
        listening_by_id = _batch_select_by_ids(
            "listening_test_attempts",
            "id, score, band_estimate",
            "id",
            (s.get("listening_attempt_id") for s in sittings_by_id.values()),
            label="listening attempts",
        )
        reading_by_id = _batch_select_by_ids(
            "reading_test_attempts",
            "id, score, band_estimate",
            "id",
            (s.get("reading_attempt_id") for s in sittings_by_id.values()),
            label="reading attempts",
        )
        essay_ids = [
            eid
            for s in sittings_by_id.values()
            for eid in (s.get("essay_task1_id"), s.get("essay_task2_id"))
            if eid
        ]
        essay_rows = _batch_select_by_ids(
            "writing_feedback_current",
            "essay_id, overall_band_score",
            "essay_id",
            essay_ids,
            label="writing essay bands",
        )
        if essay_rows is not None:
            essay_bands_by_id = {
                eid: row.get("overall_band_score") for eid, row in essay_rows.items()
            }
        essay_type_rows = _batch_select_by_ids(
            "writing_essays",
            "id, task_type",
            "id",
            essay_ids,
            label="writing essay types",
        )
        essay_task_types_by_id: Optional[dict[str, str]] = (
            {eid: str(row["task_type"]) for eid, row in essay_type_rows.items() if row.get("task_type")}
            if essay_type_rows is not None
            else None
        )
    else:
        essay_type_rows = None
        essay_task_types_by_id = None

    saved: list = []
    skipped: list = []
    for sid in sids:
        try:
            review = get_review_for_sitting(sid, sittings_by_id=sittings_by_id, exams_by_id=exams_by_id)
            if not review:
                skipped.append({"sitting_id": sid, "reason": "Chưa có hồ sơ duyệt."})
                continue
            st = review.get("status")
            if st == "queued":
                skipped.append({"sitting_id": sid, "reason": "Chưa nhận — bấm Nhận trước."})
                continue
            if st == "released":
                skipped.append({
                    "sitting_id": sid,
                    "reason": "Đã công bố — kết quả không đổi được nữa.",
                })
                continue
            try:
                # Read after the review: an essay promoted or reopened since the
                # preload must be seen before this student is signed off.
                _sit = _sitting_now(sid)
                _seen = (sittings_by_id or {}).get(sid)
                if _sit is not None and _seen is not None and any(
                        _sit.get(c) != _seen.get(c) for c in ("essay_task1_id", "essay_task2_id")):
                    # The blind trial hid or kept the Writing draft by the old essays.
                    review = get_review_for_sitting(
                        sid, sittings_by_id={sid: _sit}, exams_by_id=exams_by_id) or review
                    st = review.get("status")
                _exam = (
                    exams_by_id.get(str(_sit.get("mock_exam_id")))
                    if _sit is not None and exams_by_id is not None
                    else None
                )
                unfinished = _writing_unfinished_tasks(
                    review["sitting_id"],
                    sitting=_sit,
                    exam=_exam,
                )
            except Exception:  # noqa: BLE001 — fail closed without leaking internals
                logger.exception("[mock-review] bulk save writing check failed sitting=%s", sid)
                skipped.append({
                    "sitting_id": sid,
                    "reason": "Chưa kiểm được bài Writing. Bấm lại sau.",
                })
                continue
            if unfinished["unreviewed"] or unfinished["unpromoted"]:
                parts = []
                if unfinished["unreviewed"]:
                    parts.append(
                        f"Writing chưa duyệt xong ({', '.join(unfinished['unreviewed'])}). "
                        "Chấm và duyệt trước, hoặc mở bài này để chốt không có band Writing."
                    )
                if unfinished["unpromoted"]:
                    parts.append(
                        f"Bài {', '.join(unfinished['unpromoted'])} đã nộp nhưng chưa vào danh sách chấm. "
                        "Hệ thống đang tự tạo lại, chờ vài phút rồi tải lại bảng, hoặc mở bài này để chốt không có band Writing."
                    )
                skipped.append({"sitting_id": sid, "reason": " ".join(parts)})
                continue
            bands = _draft_final_bands(review)
            sitting_now = {sid: _sit} if _sit is not None else {}
            # Message-only pre-check — save_final_bands refuses these anyway, but
            # it says "missing skill(s): speaking"; the admin needs to know WHICH
            # row to open and why, not the field name.
            skills = _required_skills(
                review["sitting_id"],
                sittings_by_id=sitting_now,
                exams_by_id=exams_by_id,
            )
            maps = {
                "listening_by_id": listening_by_id,
                "reading_by_id": reading_by_id,
                "essay_bands_by_id": essay_bands_by_id,
                "essay_task_types_by_id": essay_task_types_by_id,
            }
            blank = [s for s in skills if bands.get(s) is None]
            if blank and _sit is not None:
                maps = _refresh_blank_skill_maps(maps, _sit, blank)
            blankable = _unconvertible_skills(
                review["sitting_id"],
                sittings_by_id=sitting_now,
                exams_by_id=exams_by_id,
                **maps,
            )
            forgotten = [s for s in blank if s not in blankable]
            # Graded Writing with no formula: saving here would drop the band and
            # still report success. An examiner who already signed the learner off
            # with a blank ('reviewed') made that choice, so it stands.
            if (st != "reviewed" and "writing" in blank
                    and "writing" not in forgotten and _writing_band_is_examiners(
                        sid,
                        sittings_by_id=sitting_now,
                        exams_by_id=exams_by_id,
                        essay_bands_by_id=maps["essay_bands_by_id"],
                        essay_task_types_by_id=maps["essay_task_types_by_id"],
                    )):
                forgotten.append("writing")
            if forgotten:
                skipped.append({
                    "sitting_id": sid,
                    "reason": "Chưa có band tự động cho %s — cần mở bài chấm tay."
                              % ", ".join(s.capitalize() for s in forgotten),
                })
                continue
            save_final_bands(
                review["id"],
                admin_id,
                bands,
                review=review,
                sittings_by_id=sitting_now,
                exams_by_id=exams_by_id,
                **maps,
            )
            saved.append(sid)
        except PermissionError:
            skipped.append({
                "sitting_id": sid,
                "reason": "Bài này do admin khác nhận — chỉ người nhận mới chốt band được.",
            })
        except (ValidationError, ConflictError, NotFoundError) as e:
            skipped.append({"sitting_id": sid, "reason": str(e)})
        except Exception:  # noqa: BLE001 — one bad sitting must not sink the batch
            logger.exception("[mock-review] bulk save bands failed sitting=%s", sid)
            skipped.append({"sitting_id": sid, "reason": _MSG_BULK_UNKNOWN_ERROR})
    logger.info(
        "[mock-review] bulk save bands by=%s saved=%d skipped=%d",
        admin_id, len(saved), len(skipped),
    )
    return {"saved": saved, "skipped": skipped}


def bulk_release_sittings(
    sitting_ids: Iterable, admin_id: UUID | str, channel: str = "in_app",
) -> dict:
    """Release many sittings' results in one action. Publishes to real students.

    Per sitting the release gates are UNCHANGED — this only loops release_results,
    it never relaxes a check:
      · the review must be 'reviewed' (final bands entered), and
      · claimed by THIS admin, and
      · its Writing must be graded + admin-reviewed (or skipped/retest-exempt).

    There is no auto-claim, and adding one would be theatre: 'reviewed' can only
    be reached through save_final_bands, which itself requires the claim — so a
    releasable review is ALWAYS already claimed, and an unclaimed one has no
    final bands to publish either way. claim() only takes a 'queued' row, so it
    could not lift another admin's review regardless.

    Every failure is reported per sitting rather than raised: a bulk action that
    aborts halfway would leave the admin guessing who got published. Returns
    {released: [sitting_id], skipped: [{sitting_id, reason}]} — callers must show
    `skipped`, never just the released count.
    """
    from services import mock_exam_service  # local import avoids import-order coupling
    released: list = []
    skipped: list = []
    for sid in sitting_ids:
        sid = str(sid)
        try:
            review = get_review_for_sitting(sid)
            if not review:
                skipped.append({"sitting_id": sid, "reason": "Chưa có hồ sơ duyệt."})
                continue
            if review.get("status") == "released" and not release_incomplete(
                review, mock_exam_service.get_sitting(sid) or {},
            ):
                skipped.append({"sitting_id": sid, "reason": "Đã công bố trước đó."})
                continue
            release_results(review["id"], admin_id, channel)
            released.append(sid)
        except ConflictError as e:
            skipped.append({"sitting_id": sid, "reason": str(e)})
        except PermissionError:
            skipped.append({
                "sitting_id": sid,
                "reason": "Bài này do admin khác nhận — chỉ người nhận mới công bố được.",
            })
        except NotFoundError as e:
            skipped.append({"sitting_id": sid, "reason": str(e)})
        except Exception:  # noqa: BLE001 — one bad sitting must not sink the batch
            logger.exception("[mock-review] bulk release failed sitting=%s", sid)
            skipped.append({"sitting_id": sid, "reason": _MSG_BULK_UNKNOWN_ERROR})
    logger.info(
        "[mock-review] bulk release by=%s released=%d skipped=%d",
        admin_id, len(released), len(skipped),
    )
    return {"released": released, "skipped": skipped}


def set_retest_flags_for_sitting(
    sitting_id: UUID | str, admin_id: UUID | str, retest_flags: dict,
) -> dict:
    """Set the per-skill 'cần test lại' decision straight from the roster.

    Deliberately does NOT touch the sitting's needs_retest gate. That flag makes
    Writing bulk-grade skip the sitting (an early cost gate); the roster's skill
    picker is an annotation of WHICH skills the student must retake, and the two
    were conflated. Product decision 2026-07-15: the picker only ever records the
    decision — grading is never blocked by it. Clearing a skill here therefore
    also never clears needs_retest; /sittings/{id}/retest stays its only owner.

    The tickable skills are _retest_skills (required + live-assessed extra).
    Ticking (true) any other or unknown skill raises SkillNotInSittingError and
    writes nothing — dropping it and answering 200 left the console with a box
    that un-ticked itself and a generic error (PC-J146). An untick (false) for
    such a skill is still ignored: the console posts all four keys. Released
    reviews are frozen — same posture as save_final_bands.
    """
    review = get_review_for_sitting(sitting_id)
    if not review:
        logger.info("[mock-review] set_retest_flags refused: sitting=%s not found (admin=%s)", sitting_id, admin_id)
        raise NotFoundError(_MSG_REVIEW_NOT_FOUND)
    if review.get("status") == "released":
        logger.info("[mock-review] set_retest_flags refused released sitting=%s admin=%s", sitting_id, admin_id)
        raise ConflictError(
            "Đã công bố — không thể đổi quyết định test lại. "
            "Kết quả đã công bố nên không đổi được nữa."
        )
    # A teacher-assessed Speaking component may live outside the exam's
    # speaking_topic_set.  It is still a real review skill once the direct
    # assessment has been saved, so the roster must retain its retest flag just
    # as save_final_bands retains its band.  Previously this endpoint filtered
    # only by _required_skills(), silently dropped ``speaking``, and the UI
    # correctly reported that the backend had not confirmed the selected flag.
    skills = _retest_skills(review, _required_skills(review["sitting_id"]))
    refused = _refused_retest_skills(retest_flags, skills)
    if refused:
        raise SkillNotInSittingError(refused)
    stored = {s: bool(retest_flags.get(s)) for s in skills if s in retest_flags}

    # The released check above is a pre-read; a concurrent release can land
    # before this write, so the UPDATE carries the same guard (PR #2089).
    response = supabase_admin.table("mock_exam_reviews").update({
        "retest_flags": stored,
    }).eq("id", str(review["id"])).neq("status", "released").execute()
    if not response.data:
        existing = supabase_admin.table("mock_exam_reviews").select(
            "id, status",
        ).eq("id", str(review["id"])).limit(1).execute()
        if not existing.data:
            logger.info("[mock-review] set_retest_flags post-check: review=%s sitting=%s not found", review["id"], sitting_id)
            raise NotFoundError(_MSG_REVIEW_NOT_FOUND)
        logger.info("[mock-review] set_retest_flags post-check released sitting=%s admin=%s", sitting_id, admin_id)
        raise ConflictError(
            "Đã công bố — không thể đổi quyết định test lại. "
            "Kết quả đã công bố nên không đổi được nữa."
        )
    logger.info(
        "[mock-review] retest flags set from roster sitting=%s by=%s flags=%s",
        sitting_id, admin_id, stored,
    )
    return response.data[0]


def _essay_can_skip(essay: dict, mock_exam_service) -> bool:
    """True only when a promoted essay matches `skip_mock_writing_grading`'s
    eligibility: still 'pending', not already skipped, and below the minimum
    word count per `writing_meets_min_words` (reused, never duplicated)."""
    return (
        bool(essay)
        and essay.get("status") == "pending"
        and not essay.get("grading_skipped_at")
        and not mock_exam_service.writing_meets_min_words(essay)
    )


def _writing_pending_details(
    sitting_id: UUID | str,
    *,
    sitting: Optional[dict] = None,
    exam: Optional[dict] = None,
    essay_by_id: Optional[dict] = None,
    writing_labels: Optional[dict[str, str]] = None,
) -> list[dict]:
    """Structured details of promoted Writing tasks that BLOCK release/finalize:
    each item is {"label": str, "essay_id": str, "can_skip": bool}."""
    from services import mock_exam_service  # local import avoids import-order coupling

    if sitting is None:
        row = supabase_admin.table("mock_exam_sittings").select(
            "mock_exam_id, assigned_skills, writing_not_applicable_at, "
            "essay_task1_id, essay_task2_id, needs_retest",
        ).eq("id", str(sitting_id)).limit(1).execute()
        if not row.data:
            return []
        sitting = row.data[0]
    if exam is None:
        e_row = supabase_admin.table("mock_exams").select(
            _REQUIRED_SKILLS_EXAM_COLS,
        ).eq("id", str(sitting["mock_exam_id"])).limit(1).execute()
        if not e_row.data:
            return []
        exam = e_row.data[0]
    if "writing" not in _required_skills_for(exam, sitting):
        return []
    if sitting.get("needs_retest"):
        return []
    tasks = [("task1", "Task 1", sitting.get("essay_task1_id")), ("task2", "Task 2", sitting.get("essay_task2_id"))]
    ids = [eid for _, _, eid in tasks if eid]
    if not ids:
        return []
    if essay_by_id is None:
        rows = supabase_admin.table("writing_essays").select(
            "id, status, grading_skipped_at, task_type, essay_text, word_count",
        ).in_("id", ids).execute().data or []
        by_id = {str(r["id"]): r for r in rows if r.get("id") is not None}
    else:
        by_id = essay_by_id
    labels = (
        writing_labels
        if writing_labels is not None
        else mock_exam_service.exam_writing_labels(exam)
    )

    out: list[dict] = []
    for slot, fallback, eid in tasks:
        if not eid:
            continue
        essay = by_id.get(str(eid)) or {}
        if essay.get("status") in _WRITING_RELEASABLE or bool(essay.get("grading_skipped_at")):
            continue
        out.append({
            "label": labels.get(slot) or fallback,
            "essay_id": str(eid),
            "can_skip": _essay_can_skip(essay, mock_exam_service),
        })
    return out


def _writing_pending_tasks(
    sitting_id: UUID | str,
    *,
    sitting: Optional[dict] = None,
    exam: Optional[dict] = None,
    essay_by_id: Optional[dict] = None,
    writing_labels: Optional[dict[str, str]] = None,
) -> list[str]:
    """Labels of Writing tasks that BLOCK release — a promoted essay not yet in
    'reviewed'/'delivered'. On release only a 'reviewed' essay is delivered
    (deliver_reviewed_essay), so publishing while an essay is still
    pending/grading/graded would give the student a Writing band with NO
    deliverable feedback. Returns [] when Writing isn't part of this sitting or
    every promoted essay is ready. Only STAMPED essays are checked — an
    unanswered Writing task (no essay id) has nothing to deliver and never
    blocks.

    A sitting flagged `needs_retest` is exempt: its Writing is intentionally
    left ungraded (bulk-grade skips needs_retest sittings), and the admin must
    still be able to publish the retest decision — so it never blocks.

    An essay the admin explicitly SKIPPED (grading_skipped_at set, mig 156 — the
    "too short, don't grade" decision) also counts as resolved: it will never
    reach 'reviewed', but the admin already ruled on it, so it must not block."""
    return [
        item["label"]
        for item in _writing_pending_details(
            sitting_id,
            sitting=sitting,
            exam=exam,
            essay_by_id=essay_by_id,
            writing_labels=writing_labels,
        )
    ]


def _writing_unfinished_tasks(
    sitting_id: UUID | str,
    *,
    sitting: Optional[dict] = None,
    exam: Optional[dict] = None,
    essay_by_id: Optional[dict] = None,
    writing_labels: Optional[dict[str, str]] = None,
) -> dict[str, list]:
    """Shared unfinished-Writing check wrapping `_writing_pending_details` (1248/1252):
    - `unreviewed`: labels of promoted essays not yet 'reviewed'/'delivered' and
      not explicitly skipped (`grading_skipped_at`).
    - `unpromoted`: labels of tasks configured on the exam where
      `writing_submission` has non-blank text, yet no essay row id is stamped yet.
    - `pending_items`: structured dicts `{label, essay_id, can_skip}` combining
      `unreviewed` details and `unpromoted` entries (`essay_id=None, can_skip=False`).

    Exempts retakes without Writing, exams without Writing, `needs_retest`, and
    `writing_not_applicable_at`. Labels come from `_writing_labels` (via
    `exam_writing_labels`), never hardcoded when available."""
    from services import mock_exam_service  # local import avoids import-order coupling

    if sitting is None:
        row = supabase_admin.table("mock_exam_sittings").select(
            "mock_exam_id, assigned_skills, writing_not_applicable_at, "
            "essay_task1_id, essay_task2_id, writing_submission, needs_retest",
        ).eq("id", str(sitting_id)).limit(1).execute()
        if not row.data:
            return {"unreviewed": [], "unpromoted": [], "pending_items": []}
        sitting = row.data[0]
    if exam is None:
        e_row = supabase_admin.table("mock_exams").select(
            _REQUIRED_SKILLS_EXAM_COLS,
        ).eq("id", str(sitting["mock_exam_id"])).limit(1).execute()
        if not e_row.data:
            return {"unreviewed": [], "unpromoted": [], "pending_items": []}
        exam = e_row.data[0]
    if "writing" not in _required_skills_for(exam, sitting):
        return {"unreviewed": [], "unpromoted": [], "pending_items": []}
    if sitting.get("needs_retest"):
        return {"unreviewed": [], "unpromoted": [], "pending_items": []}

    labels = (
        writing_labels
        if writing_labels is not None
        else mock_exam_service.exam_writing_labels(exam)
    )
    unreviewed_details = _writing_pending_details(
        sitting_id,
        sitting=sitting,
        exam=exam,
        essay_by_id=essay_by_id,
        writing_labels=labels,
    )
    unreviewed = [item["label"] for item in unreviewed_details]
    tasks_set = set(mock_exam_service.writing_tasks_set(exam))
    ws = sitting.get("writing_submission") if isinstance(sitting.get("writing_submission"), dict) else {}
    unpromoted: list[str] = []
    unpromoted_details: list[dict] = []
    for slot, fallback, id_col in (
        ("task1", "Task 1", "essay_task1_id"),
        ("task2", "Task 2", "essay_task2_id"),
    ):
        if sitting.get(id_col) or slot not in tasks_set:
            continue
        blob = ws.get(slot) if isinstance(ws.get(slot), dict) else {}
        raw_text = blob.get("text")
        if isinstance(raw_text, str) and raw_text.strip():
            lbl = labels.get(slot) or fallback
            unpromoted.append(lbl)
            unpromoted_details.append({"label": lbl, "essay_id": None, "can_skip": False})
    return {
        "unreviewed": unreviewed,
        "unpromoted": unpromoted,
        "pending_items": [*unreviewed_details, *unpromoted_details],
    }


def _clear_raw_exam_attempt_bands(sitting: dict) -> bool:
    """Blank the stored band of a raw-score exam's papers; True for such an exam.

    Papers graded before the rule still carry one, and the learner's own pages
    read it from the attempt once the seal is lifted. Runs while still sealed
    and is safe to repeat."""
    from services import mock_exam_service

    try:
        raw = mock_exam_service.exam_reports_raw_scores(
            mock_exam_service.get_published_exam_by_id(sitting.get("mock_exam_id")), strict=True)
    except Exception as exc:  # noqa: BLE001 — an unread paper must not publish a band
        logger.exception("[mock-review] paper size check failed sitting=%s", sitting.get("id"))
        raise ConflictError("Chưa kiểm được số câu của đề nên chưa công bố. Hãy thử lại sau.") from exc
    if raw:
        for col, table in (("listening_attempt_id", "listening_test_attempts"),
                           ("reading_attempt_id", "reading_test_attempts")):
            if sitting.get(col):
                supabase_admin.table(table).update({"band_estimate": None}).eq(
                    "id", str(sitting[col])).execute()
    return raw


def _release_status_refusal_message(status: Optional[str]) -> str:
    if status == "void":
        return _MSG_SITTING_VOID
    if status == "released":
        return "Hồ sơ này đã được công bố trước đó. Tải lại bảng để xem."
    return "Chưa chốt band nên chưa công bố được. Bấm Lưu & chốt band trước."


def _resume_released_review(cur: dict, review_id: UUID, admin_id: UUID) -> Optional[dict]:
    """874 Nhánh 2: resume half-finished release without overwriting original
    released_at / released_by / release_channel / delivered_at."""
    from services import mock_exam_service as _mes
    _sit = _mes.get_sitting(cur["sitting_id"]) or {}
    if _sit.get("status") == "void":
        logger.info("[mock-review] release-resume refused void sitting=%s review=%s", cur["sitting_id"], review_id)
        raise ConflictError(_MSG_SITTING_VOID)
    has_writing_band = (cur.get("final_bands") or {}).get("writing") is not None
    pending = _writing_pending_tasks(cur["sitting_id"]) if has_writing_band else []
    if pending:
        raise ConflictError(
            "Chưa thể công bố: bài Writing chưa được chấm & duyệt ("
            + ", ".join(pending)
            + "). Hãy chấm từng bài rồi bấm 'Lưu & duyệt' trước khi công bố."
        )
    needs_unseal = _sitting_still_locked(_sit)
    needs_deliver = _has_undelivered_reviewed_writing(_sit)
    if needs_unseal or needs_deliver:
        if needs_unseal:
            unsealed_retry = supabase_admin.table("mock_exam_sittings").update({
                "status": "released",
                "sealed": False,
            }).eq("id", str(cur["sitting_id"])).neq("status", "void").execute()
            if not unsealed_retry.data:
                try:
                    supabase_admin.table("mock_exam_reviews").update({
                        "status":          "void",
                        "released_at":     None,
                        "released_by":     None,
                        "release_channel": None,
                        "delivered_at":    None,
                    }).eq("id", str(review_id)).eq("status", "released").execute()
                except Exception:  # noqa: BLE001
                    logger.exception(
                        "[mock-review] release-resume: review void-back failed review=%s sitting=%s",
                        review_id, cur["sitting_id"],
                    )
                raise ConflictError(_MSG_SITTING_VOID)
        _deliver_writing_for_sitting(cur["sitting_id"])
        logger.info(
            "[mock-review] RELEASE-RESUMED review=%s sitting=%s by admin=%s (needs_unseal=%s needs_deliver=%s)",
            review_id, cur["sitting_id"], admin_id, needs_unseal, needs_deliver,
        )
        return cur
    return None


def release_results(
    review_id: UUID,
    admin_id: UUID,
    channel: str = "in_app",
    decision_version: Optional[str] = None,
) -> dict:
    """Release results to the student — the single moment the seal is lifted.

    Requires the review to be in 'reviewed' (final bands entered) AND — when the
    sitting has Writing — every promoted essay graded + admin-reviewed (else the
    student would get a Writing band with no deliverable feedback). Flips the
    review to 'released' with a full audit stamp AND flips the sitting to
    status='released' + sealed=False. After this, the domain review/result
    endpoints (which check sitting.sealed) start returning scores.

    When ``decision_version`` is provided, checks the hash of (final_bands,
    examiner_comment_vi, retest_flags) and guards the UPDATE with the exact raw
    ``updated_at`` string just read, retrying up to 3 times on 0-row CAS misses.
    Each retry recomputes ``_writing_pending_tasks``; an already-'released' but
    incomplete sitting (874) bypasses the hash check so resume still works.
    """
    if channel not in ("in_app", "email", "manual"):
        logger.info("[mock-review] release refused invalid channel (review=%s admin=%s)", review_id, admin_id)
        raise ValidationError("Kênh công bố không hợp lệ. Chọn lại kênh rồi thử lại.")

    from services import mock_exam_service as _mes

    released_row: Optional[dict] = None
    max_attempts = _CAS_MAX_ATTEMPTS if decision_version is not None else 1
    for attempt in range(max_attempts):
        review = get_review(review_id)
        raw_exam_bands: dict = {}
        if decision_version is not None:
            if not review:
                logger.info("[mock-review] release refused: review=%s not found (admin=%s)", review_id, admin_id)
                raise NotFoundError(_MSG_REVIEW_NOT_FOUND)
            if review.get("claimed_by") != str(admin_id):
                logger.info(
                    "[mock-review] release refused ownership review=%s status=%s holder=%s admin=%s",
                    review_id, review.get("status"), review.get("claimed_by"), admin_id,
                )
                raise PermissionError(_ownership_refusal_message(review, admin_id))
            if review.get("status") == "released":
                resumed = _resume_released_review(review, review_id, admin_id)
                if resumed is not None:
                    return resumed
                logger.info("[mock-review] release refused already released review=%s admin=%s", review_id, admin_id)
                raise ConflictError(_release_status_refusal_message(review.get("status")))
            if review.get("status") != "reviewed":
                logger.info("[mock-review] release refused status review=%s status=%s admin=%s", review_id, review.get("status"), admin_id)
                raise ConflictError(_release_status_refusal_message(review.get("status")))
        if review:
            _sitting = _mes.get_sitting(review["sitting_id"]) or {}
            if _sitting.get("status") == "void":
                logger.info("[mock-review] release refused void sitting=%s review=%s", review["sitting_id"], review_id)
                raise ConflictError(_MSG_SITTING_VOID)
            has_writing_band = (review.get("final_bands") or {}).get("writing") is not None
            pending = _writing_pending_tasks(review["sitting_id"]) if has_writing_band else []
            if pending:
                hint = ""
                try:
                    details = _writing_pending_details(review["sitting_id"])
                    if any(item.get("can_skip") for item in details):
                        hint = " Bài dưới số từ tối thiểu thì có thể bấm Bỏ qua chấm."
                except Exception:  # noqa: BLE001 — advisory hint must never weaken the gate
                    logger.warning(
                        "[mock-review] release skip hint read failed sitting=%s",
                        review["sitting_id"],
                        exc_info=True,
                    )
                raise ConflictError(
                    "Chưa thể công bố: bài Writing chưa được chấm & duyệt ("
                    + ", ".join(pending)
                    + "). Hãy chấm từng bài rồi bấm 'Lưu & duyệt' trước khi công bố."
                    + hint
                )
            if decision_version is not None and compute_decision_version(review) != decision_version:
                raise ReviewChangedError("Hồ sơ này vừa được lưu ở một tab khác.")
            if (review.get("status") == "reviewed" and review.get("claimed_by") == str(admin_id)
                    and _clear_raw_exam_attempt_bands(_sitting)):
                # Clean the stored row itself, not get_review's copy: that one keeps
                # the bands when its own paper lookup fails, and may hide an
                # unreviewed Writing draft that must stay on the row.
                stored = supabase_admin.table("mock_exam_reviews").select(
                    "final_bands, ai_draft").eq("id", str(review_id)).limit(1).execute().data
                if not stored:
                    raise NotFoundError(_MSG_REVIEW_NOT_FOUND)
                clean = _without_lr_bands(stored[0])
                raw_exam_bands = {k: clean.get(k) or {} for k in ("final_bands", "ai_draft")}

        seen_status = (review or {}).get("status")
        if seen_status == "reviewed" or decision_version is not None:
            q = supabase_admin.table("mock_exam_reviews").update({
                "status":          "released",
                "released_at":     _now_iso(),
                "released_by":     str(admin_id),
                "release_channel": channel,
                "delivered_at":    _now_iso(),
                **raw_exam_bands,
            }).eq("id", str(review_id)).eq("claimed_by", str(admin_id)).eq(
                "status", "reviewed",
            )
            if decision_version is not None and review is not None and review.get("updated_at") is not None:
                q = q.eq("updated_at", review["updated_at"])
            response = q.execute()
            if response.data:
                released_row = response.data[0]
                break
        if decision_version is None:
            existing = supabase_admin.table("mock_exam_reviews").select(
                "id, status, claimed_by, sitting_id, final_bands, released_at, released_by, release_channel, delivered_at",
            ).eq("id", str(review_id)).limit(1).execute()
            if not existing.data:
                logger.info("[mock-review] release post-check: review=%s not found (admin=%s)", review_id, admin_id)
                raise NotFoundError(_MSG_REVIEW_NOT_FOUND)
            cur = existing.data[0]
            if cur.get("claimed_by") != str(admin_id):
                logger.info(
                    "[mock-review] release post-check ownership review=%s status=%s holder=%s admin=%s",
                    review_id, cur.get("status"), cur.get("claimed_by"), admin_id,
                )
                raise PermissionError(_ownership_refusal_message(cur, admin_id))
            if cur.get("status") == "released":
                resumed = _resume_released_review(cur, review_id, admin_id)
                if resumed is not None:
                    return resumed
            refused_status = seen_status if cur["status"] == "reviewed" else cur["status"]
            logger.info("[mock-review] release post-check status review=%s status=%s admin=%s", review_id, refused_status, admin_id)
            raise ConflictError(_release_status_refusal_message(refused_status))
        logger.info(
            "[mock-review] release_results CAS retry %d/%d review=%s",
            attempt + 1, max_attempts, review_id,
        )

    if released_row is None:
        raise ReviewChangedError("Hồ sơ vừa thay đổi liên tục khi đang công bố. Tải lại hồ sơ rồi thử lại.")

    review = released_row
    # Lift the seal on the sitting — scores become visible from here. The void
    # check above is a pre-read: a void committing after it (and after the
    # review flip, which void_sitting then leaves alone) must not be unsealed,
    # so the guard is in the UPDATE itself (PR #2089). fn_void_sitting refuses
    # a released sitting, so once this matches no void can follow.
    unsealed = supabase_admin.table("mock_exam_sittings").update({
        "status": "released",
        "sealed": False,
    }).eq("id", str(review["sitting_id"])).neq("status", "void").execute()
    if not unsealed.data:
        # The sitting was voided in between. Leave it sealed and give the review
        # the state void_sitting would have given it had it landed first.
        try:
            supabase_admin.table("mock_exam_reviews").update({
                "status":          "void",
                "released_at":     None,
                "released_by":     None,
                "release_channel": None,
                "delivered_at":    None,
            }).eq("id", str(review_id)).eq("status", "released").execute()
        except Exception:  # noqa: BLE001 — the 409 below still reports the refusal
            logger.exception(
                "[mock-review] release: review void-back failed review=%s sitting=%s",
                review_id, review["sitting_id"],
            )
        logger.warning(
            "[mock-review] release refused: sitting=%s voided during release review=%s",
            review["sitting_id"], review_id,
        )
        raise ConflictError(_MSG_SITTING_VOID)

    # Deliver the Writing feedback in the same action — CÔNG BỐ is the one
    # moment everything unlocks for the student (2026-07-12). Only a 'reviewed'
    # essay (admin approved the AI grade) flips to 'delivered'; a still-'graded'
    # or 'pending' essay is left as-is and the student just won't see Writing
    # feedback yet. Best-effort — a delivery hiccup must not fail the release.
    _deliver_writing_for_sitting(review["sitting_id"])

    logger.info(
        "[mock-review] RELEASED review=%s sitting=%s by admin=%s channel=%s",
        review_id, review["sitting_id"], admin_id, channel,
    )
    return review


def _undelivered_reviewed_essays(sittings: Iterable[dict]) -> set[str]:
    """Ids of the sittings' promoted Writing essays that are still 'reviewed'."""
    ids = [str(e) for s in sittings for e in (s.get("essay_task1_id"), s.get("essay_task2_id")) if e]
    if not ids:
        return set()
    rows = (
        supabase_admin.table("writing_essays")
        .select("id, status")
        .in_("id", ids)
        .eq("status", "reviewed")
        .execute()
    ).data or []
    return {str(r["id"]) for r in rows}


def _has_undelivered_reviewed_writing(sitting: dict) -> bool:
    return bool(_undelivered_reviewed_essays([sitting]))


def _sitting_still_locked(sitting: dict) -> bool:
    return sitting.get("status") != "released" or bool(sitting.get("sealed"))


def release_incomplete(review: dict, sitting: dict) -> bool:
    """The review says 'released' but the learner cannot see all of it yet: the
    sitting is still locked, or a reviewed essay was not delivered. Releasing
    again finishes it."""
    if review.get("status") != "released" or not sitting.get("id") or sitting.get("status") == "void":
        return False
    return _sitting_still_locked(sitting) or _has_undelivered_reviewed_writing(sitting)


def _deliver_writing_for_sitting(sitting_id: str) -> None:
    """On release, push each of the sitting's promoted Writing essays that the
    admin has reviewed to 'delivered' so the student can open the detailed
    feedback (writing-result.html gates on status=='delivered'). Idempotent,
    never raises."""
    try:
        from services import essay_service
        row = supabase_admin.table("mock_exam_sittings").select(
            "essay_task1_id, essay_task2_id",
        ).eq("id", str(sitting_id)).limit(1).execute()
        if not row.data:
            return
        s = row.data[0]
        for essay_id in (s.get("essay_task1_id"), s.get("essay_task2_id")):
            if essay_id and essay_service.deliver_reviewed_essay(str(essay_id)):
                logger.info("[mock-review] delivered writing essay=%s (sitting=%s)",
                            essay_id, sitting_id)
    except Exception:
        logger.exception("[mock-review] deliver-writing failed sitting=%s", sitting_id)


def _essay_bands(essay_ids: list) -> dict:
    """essay_id → overall_band_score from the CURRENT feedback version (the view
    reflects admin edits after review, so a reviewed essay yields its approved
    band)."""
    ids = [str(e) for e in essay_ids if e]
    if not ids:
        return {}
    rows = supabase_admin.table("writing_feedback_current").select(
        "essay_id, overall_band_score",
    ).in_("essay_id", ids).execute().data or []
    return {r["essay_id"]: r.get("overall_band_score") for r in rows if r.get("essay_id")}


def _merge_review_ai_draft(sitting_id: UUID | str, patch: dict) -> None:
    """Read-modify-write `patch` into the sitting's review.ai_draft (nháp only)."""
    def _build(review: dict) -> dict:
        draft = dict(review.get("ai_draft") or {})
        draft.update(patch)
        return {"ai_draft": draft}

    _cas_update_review_json_columns(
        sitting_id=sitting_id,
        select_cols="id, ai_draft, updated_at",
        build_update=_build,
    )


def _weighted_writing_band(id1: str, band1: float, id2: str, band2: float) -> Optional[float]:
    """IELTS Writing band: Task 2 counts double, whichever slot holds it.

    None when the exam set two tasks of the same type: IELTS has no weighting
    for that, so the examiner sets the Writing band."""
    is_task1 = _essays_are_task1(id1, id2)
    if is_task1[0] == is_task1[1]:
        return None
    w1, w2 = (1.0, 2.0) if is_task1[0] else (2.0, 1.0)
    return ielts_round((w1 * band1 + w2 * band2) / 3.0)


def _essays_are_task1(
    id1: str,
    id2: str,
    *,
    task_types_by_id: Optional[dict[str, str]] = None,
) -> tuple[bool, bool]:
    """Whether each of a sitting's two essays answers a Task 1 prompt. An essay
    with no stored type keeps the type of its slot (first = Task 1)."""
    if task_types_by_id is not None:
        t1 = task_types_by_id.get(id1)
        t2 = task_types_by_id.get(id2)
        return (t1.startswith("task1") if t1 else True), (t2.startswith("task1") if t2 else False)
    rows = supabase_admin.table("writing_essays").select("id, task_type").in_(
        "id", [id1, id2],
    ).execute().data or []
    by_id = {str(r["id"]): str(r["task_type"]).startswith("task1")
             for r in rows if r.get("task_type")}
    return by_id.get(id1, True), by_id.get(id2, False)


def sync_writing_band_for_essay(essay_id: str) -> None:
    """When a mock Writing essay is reviewed, roll the sitting's overall Writing
    band — IELTS Task 1 + Task 2×2, weighted then rounded — into its review's
    ai_draft as a PRE-FILLED suggestion (the mock console pre-populates the
    Writing band input from it; the examiner can still override, and the overall
    is always recomputed from the confirmed final_bands, never from the draft).

    Computed only once BOTH task essays carry a band — a still-ungraded or
    admin-skipped task means the examiner sets Writing manually. Best-effort:
    never raises (a suggestion must not fail the reviewer's save)."""
    try:
        er = supabase_admin.table("writing_essays").select("sitting_id").eq(
            "id", str(essay_id),
        ).limit(1).execute().data
        if not er or not er[0].get("sitting_id"):
            return  # not a mock essay
        sitting_id = er[0]["sitting_id"]
        srow = supabase_admin.table("mock_exam_sittings").select(
            "essay_task1_id, essay_task2_id",
        ).eq("id", str(sitting_id)).limit(1).execute().data
        if not srow:
            return
        t1_id, t2_id = srow[0].get("essay_task1_id"), srow[0].get("essay_task2_id")
        if not t1_id or not t2_id:
            return  # need both tasks to weight the Writing band
        if _blind_trial_active():
            status_by_id = _reviewed_essay_statuses([str(t1_id), str(t2_id)])
            if not _both_tasks_reviewed_from_map(str(t1_id), str(t2_id), status_by_id):
                return  # fail-closed: hide AI-only suggestion unless both tasks are reviewed/delivered
        bands = _essay_bands([t1_id, t2_id])
        b1, b2 = bands.get(str(t1_id)), bands.get(str(t2_id))
        if b1 is None or b2 is None:
            return  # a task not graded yet (or skipped) → examiner sets it manually
        writing_band = _weighted_writing_band(str(t1_id), float(b1), str(t2_id), float(b2))
        if writing_band is None:
            return  # two tasks of one type → examiner sets the band
        _merge_review_ai_draft(sitting_id, {
            "writing": {"band": writing_band, "task1_band": float(b1), "task2_band": float(b2)},
        })
        logger.info(
            "[mock-review] synced writing band=%s (T1=%s T2=%s) sitting=%s",
            writing_band, b1, b2, sitting_id,
        )
    except Exception:  # noqa: BLE001 — suggestion only, never fatal
        logger.exception("[mock-review] sync writing band failed essay=%s", essay_id)


def record_writing_review_timing(
    essay_id: str,
    *,
    active_seconds: int,
    admin_id: Optional[str] = None,
) -> None:
    """Best-effort record of active grading seconds/minutes for a mock Writing essay
    inside mock_exam_reviews.per_skill_notes['writing_timing']."""
    try:
        sec = max(0, min(86400, int(active_seconds)))
        er = supabase_admin.table("writing_essays").select("sitting_id").eq(
            "id", str(essay_id),
        ).limit(1).execute().data
        if not er or not er[0].get("sitting_id"):
            return
        sitting_id = er[0]["sitting_id"]
        srow = supabase_admin.table("mock_exam_sittings").select(
            "essay_task1_id, essay_task2_id",
        ).eq("id", str(sitting_id)).limit(1).execute().data
        slot = "essay"
        if srow:
            if str(srow[0].get("essay_task1_id") or "") == str(essay_id):
                slot = "task1"
            elif str(srow[0].get("essay_task2_id") or "") == str(essay_id):
                slot = "task2"
        def _build(rv: dict) -> dict:
            notes = dict(rv.get("per_skill_notes") or {})
            timing = dict(notes.get("writing_timing") or {})
            timing[slot] = {
                "essay_id": str(essay_id),
                "active_seconds": sec,
                "minutes": round(sec / 60.0, 2),
                "recorded_by": str(admin_id) if admin_id else None,
                "recorded_at": _now_iso(),
            }
            notes["writing_timing"] = timing
            return {"per_skill_notes": notes}

        _cas_update_review_json_columns(
            sitting_id=sitting_id,
            select_cols="id, per_skill_notes, updated_at",
            build_update=_build,
        )
    except Exception:  # noqa: BLE001 — telemetry only, never fail save
        logger.warning("[mock-review] record writing timing skipped essay=%s", essay_id, exc_info=True)


def blankable_skills_for_sitting(sitting_id: UUID | str) -> set:
    """Public: the skills the examiner may leave blank (no published band for
    their raw score). The review console needs this to tell "no band exists"
    from "you forgot one" — see _unconvertible_skills_detail."""
    return _unconvertible_skills(sitting_id)


def blankable_reasons_for_sitting(sitting_id: UUID | str) -> dict[str, str]:
    """Public: {skill: reason} for blankable skills of *sitting_id*."""
    return _unconvertible_skills_detail(sitting_id)


def sitting_writing_labels(sitting_id: UUID | str) -> dict[str, str]:
    """Per-slot Writing labels for the exam owning *sitting_id*."""
    from services import mock_exam_service

    s = supabase_admin.table("mock_exam_sittings").select(
        "mock_exam_id",
    ).eq("id", str(sitting_id)).limit(1).execute().data
    if not s or not s[0].get("mock_exam_id"):
        return {}
    e = supabase_admin.table("mock_exams").select(
        "writing_task1_prompt_id, writing_task2_prompt_id",
    ).eq("id", str(s[0]["mock_exam_id"])).limit(1).execute().data
    return mock_exam_service.exam_writing_labels(e[0] if e else None)


def required_skills_for_sitting(sitting_id: UUID | str) -> list:
    """Public: the skills the admin must band for this sitting (Speaking optional
    for LRW-only exams). Used by the console to render/validate the band form."""
    return list(_required_skills(sitting_id))


def _try_parse_band(value) -> Optional[float]:
    if value is None or isinstance(value, bool):
        return None
    try:
        parsed = float(value)
    except (TypeError, ValueError):
        return None
    return parsed if math.isfinite(parsed) else None


def _band_mismatches(review: Optional[dict]) -> list[dict]:
    """Return skills where both final_bands and ai_draft carry numeric bands that differ.

    Must run AFTER ``_strip_unreviewed_writing_drafts`` so blind-mode unreviewed
    Writing drafts never leak suggested bands. Released reviews always return [].
    """
    if not isinstance(review, dict) or review.get("status") == "released":
        return []
    final_bands = review.get("final_bands")
    ai_draft = review.get("ai_draft")
    if not isinstance(final_bands, dict) or not isinstance(ai_draft, dict):
        return []
    out: list[dict] = []
    for skill in _SKILLS:
        final_num = _try_parse_band(final_bands.get(skill))
        graded_num = _try_parse_band(_draft_band_value(ai_draft.get(skill)))
        if final_num is None or graded_num is None:
            continue
        if abs(final_num - graded_num) > 1e-9:
            out.append({"skill": skill, "final": final_num, "graded": graded_num})
    return out


def get_review(review_id: UUID) -> Optional[dict]:
    response = supabase_admin.table("mock_exam_reviews").select("*").eq(
        "id", str(review_id),
    ).limit(1).execute()
    if not response.data:
        return None
    review = _strip_raw_exam_bands(_strip_unreviewed_writing_drafts([response.data[0]]))[0]
    review["band_mismatches"] = _band_mismatches(review)
    return review


def get_review_for_sitting(
    sitting_id: UUID,
    *,
    sittings_by_id: Optional[dict[str, dict]] = None,
    exams_by_id: Optional[dict[str, dict]] = None,
) -> Optional[dict]:
    response = supabase_admin.table("mock_exam_reviews").select("*").eq(
        "sitting_id", str(sitting_id),
    ).limit(1).execute()
    if not response.data:
        return None
    review = _strip_raw_exam_bands(
        _strip_unreviewed_writing_drafts([response.data[0]], sittings_by_id),
        sittings_by_id=sittings_by_id, exams_by_id=exams_by_id,
    )[0]
    review["band_mismatches"] = _band_mismatches(review)
    return review


_DISPLAY_NAME_CHUNK = 100


def resolve_display_names(user_ids: Iterable[str]) -> dict:
    """user_id → display name, same fallback chain as pdf_generator.py
    (display_name, else email, else '—'). Batched in chunks of at most 100 ids
    so long exam rosters never exceed the PostgREST URL-length limit."""
    ids = list(dict.fromkeys(str(u) for u in user_ids if u))
    if not ids:
        return {}
    out: dict = {}
    for start in range(0, len(ids), _DISPLAY_NAME_CHUNK):
        chunk = ids[start:start + _DISPLAY_NAME_CHUNK]
        res = supabase_admin.table("users").select("id, display_name, email").in_(
            "id", chunk,
        ).execute()
        for r in (res.data or []):
            out[r["id"]] = r.get("display_name") or r.get("email") or "—"
    return out


def speaking_machine_bands_for_sessions(session_ids: Iterable[str]) -> Optional[dict]:
    """Read-only aggregate of machine-graded Speaking bands for a sitting's sessions."""
    ordered_ids = list(dict.fromkeys(str(sid) for sid in (session_ids or []) if sid))
    if not ordered_ids:
        return None
    try:
        res = supabase_admin.table("sessions").select(
            "id, band_fc, band_lr, band_gra, band_p",
        ).in_("id", ordered_ids).execute()
    except Exception as exc:  # noqa: BLE001 — reference-only lookup never blocks review load
        logger.warning("[mock-review] speaking machine bands lookup failed: %s", exc)
        return None
    rows = res.data or []
    if not rows:
        return None
    by_id = {str(r["id"]): r for r in rows if r.get("id") is not None}
    ordered_rows = [by_id.get(sid, {}) for sid in ordered_ids]
    return compute_speaking_machine_bands(ordered_rows)


def retest_summary(mock_exam_id: str) -> dict:
    """Per-exam retest counts (2026-07-12, mig 152) — how many sittings an
    admin flagged as needing a retest, broken out per skill, plus the roster
    of flagged students. Sittings with no review yet or a review whose
    retest_flags are all false/absent don't appear in `students`.

    reviewed_sittings only counts reviews in status IN ('reviewed', 'released')
    — a still-'queued'/'claimed' review must not be counted as "đã duyệt" (it
    would otherwise misreport as a clean pass). That count is now derived
    separately from the flag scan: since 2026-07-15 the roster's skill picker
    writes retest_flags on a queued review, so the two no longer share a filter.

    A student counts as "cần test lại" if EITHER the admin set the early
    sitting-level needs_retest flag (mig 153, decided from L/R before grading)
    OR any review of theirs has a per-skill retest flag true — in ANY status, so
    a decision made from the roster shows up immediately rather than waiting on
    final bands. per_skill is the per-skill breakdown (from reviews only); an
    early-flagged sitting with no flags of its own appears in `students` with
    empty skills."""
    sittings = supabase_admin.table("mock_exam_sittings").select(
        "id, user_id, needs_retest",
    ).eq("mock_exam_id", str(mock_exam_id)).neq("status", "void").execute().data or []
    sitting_by_id = {s["id"]: s for s in sittings}
    total = len(sittings)

    # Flags come from reviews in ANY status. save_final_bands() used to be their
    # only writer, so this once filtered to reviewed/released — but the roster's
    # skill picker (2026-07-15) writes them on a still-queued review, and the
    # client refreshes this summary the moment it posts. Filtering here made a
    # just-saved decision invisible until final bands were entered (Codex review,
    # PR #776). reviewed_sittings keeps its own stricter count below.
    reviews: list = []
    if sitting_by_id:
        reviews = supabase_admin.table("mock_exam_reviews").select(
            "sitting_id, retest_flags, status",
        ).in_("sitting_id", list(sitting_by_id.keys())).execute().data or []

    names = resolve_display_names(s.get("user_id") for s in sittings)

    per_skill = {s: 0 for s in _SKILLS}
    flagged_by_sitting: dict = {}   # sitting_id → active skills (deduped)
    for r in reviews:
        flags = r.get("retest_flags") or {}
        active = [s for s in _SKILLS if flags.get(s)]
        if not active:
            continue
        for s in active:
            per_skill[s] += 1
        flagged_by_sitting[r["sitting_id"]] = active

    # Early sitting-level flags — a student the admin marked for retake before
    # (or without) a completed per-skill review. No skill breakdown to add.
    for sid, s in sitting_by_id.items():
        if s.get("needs_retest") and sid not in flagged_by_sitting:
            flagged_by_sitting[sid] = []

    flagged_students = [
        {
            "sitting_id":   sid,
            # user_id lets the retake-assign UI build per-student assignments
            # directly (mock_exam_assignments is keyed on user_id).
            "user_id":      (sitting_by_id.get(sid) or {}).get("user_id"),
            "student_name": names.get((sitting_by_id.get(sid) or {}).get("user_id"), "—"),
            "skills":       skills,
        }
        for sid, skills in flagged_by_sitting.items()
    ]

    return {
        "mock_exam_id":       str(mock_exam_id),
        "total_sittings":     total,
        # Strictly the COMPLETED reviews — a queued/claimed one carrying a retest
        # flag is not "đã duyệt" and counting it would misreport a clean pass.
        "reviewed_sittings":  sum(
            1 for r in reviews if r.get("status") in ("reviewed", "released")
        ),
        "needs_retest_count": len(flagged_students),
        "per_skill":          per_skill,
        "students":           flagged_students,
    }


def get_queue(
    status_filter: Optional[Iterable[str]] = None,
    mock_exam_id: Optional[str] = None,
) -> list[dict]:
    """Active review queue (FIFO). Defaults to {queued, claimed, reviewed} so a
    sitting whose final bands are saved (reviewed) but not yet released stays
    visible for release — it must not vanish if the admin navigates away or the
    release call fails.

    mock_exam_id scopes the queue to ONE exam's sittings — the console reviews
    one exam at a time, never a cross-exam batch (2026-07-12). Each row is
    enriched with student_name so the console shows who the sitting belongs
    to instead of a raw sitting UUID."""
    statuses = list(status_filter) if status_filter else ["queued", "claimed", "reviewed"]
    q = supabase_admin.table("mock_exam_reviews").select("*").in_("status", statuses)

    sitting_by_id: dict = {}
    if mock_exam_id:
        sittings = supabase_admin.table("mock_exam_sittings").select(
            "id, user_id, essay_task1_id, essay_task2_id",
        ).eq(
            "mock_exam_id", str(mock_exam_id),
        ).execute().data or []
        sitting_by_id = {s["id"]: s for s in sittings}
        if not sitting_by_id:
            return []
        q = q.in_("sitting_id", list(sitting_by_id.keys()))

    reviews = (q.order("created_at", desc=False).execute().data) or []

    missing_ids = [r["sitting_id"] for r in reviews if r["sitting_id"] not in sitting_by_id]
    if missing_ids:
        extra = supabase_admin.table("mock_exam_sittings").select(
            "id, user_id, essay_task1_id, essay_task2_id",
        ).in_(
            "id", missing_ids,
        ).execute().data or []
        sitting_by_id.update({s["id"]: s for s in extra})

    reviews = _strip_raw_exam_bands(_strip_unreviewed_writing_drafts(reviews, sitting_by_id or None))
    names = resolve_display_names(s.get("user_id") for s in sitting_by_id.values())
    for r in reviews:
        sitting = sitting_by_id.get(r["sitting_id"]) or {}
        r["student_name"] = names.get(sitting.get("user_id"), "—")
    return reviews


def _draft_band_value(v):
    """ai_draft chứa band theo HAI hình dạng — {band: x} và số trần — đúng như
    draftBandOf() phía console. Chỉ nhận dict là hình dạng số trần thành '—'
    trên roster trong khi màn chi tiết vẫn thấy band (Codex #873)."""
    if isinstance(v, dict):
        return v.get("band")
    return v if isinstance(v, (int, float)) else None


def roster_response(mock_exam_id: str) -> dict:
    """Per-exam roster payload: rows + once-per-exam ``writing_labels``."""
    from services import mock_exam_service

    exam_rows = supabase_admin.table("mock_exams").select(
        _REQUIRED_SKILLS_EXAM_COLS,
    ).eq("id", str(mock_exam_id)).limit(1).execute().data or []
    exam = exam_rows[0] if exam_rows else None
    writing_labels = mock_exam_service.exam_writing_labels(exam) if exam else {}
    return {
        "roster": _build_roster(mock_exam_id, exam=exam, writing_labels=writing_labels),
        "writing_labels": writing_labels,
    }


def roster(mock_exam_id: str) -> list[dict]:
    """Per-exam class roster for the review console (2026-07-12) — one row per
    sitting with a per-skill preliminary snapshot."""
    return _build_roster(mock_exam_id)


def _build_roster(
    mock_exam_id: str,
    *,
    exam: Optional[dict] = None,
    writing_labels: Optional[dict[str, str]] = None,
) -> list[dict]:
    """Per-exam class roster for the review console (2026-07-12) — one row per
    sitting with a per-skill preliminary snapshot. The console renders a grid:
    rows = students, columns = the 4 skills + claim status. Listening/Reading
    show correct-count/total (the auto-grade off the attempt), Writing shows
    per-task word counts (denormalized on the sitting), Speaking shows the
    session count, and the claim column comes from the sitting's review status.

    Preliminary only — the L/R 'score' is the machine grade, the real bands are
    the admin's. Includes still-in-progress sittings (no review row yet →
    review_id=None, not clickable into detail). Excludes voided sittings.
    Batched attempt/review lookups avoid N+1. Ordered by student name."""
    from services import mock_exam_service  # local import avoids import-order coupling
    sittings = supabase_admin.table("mock_exam_sittings").select(
        "id, user_id, status, sealed, listening_attempt_id, reading_attempt_id, "
        "writing_submission, essay_task1_id, essay_task2_id, speaking_session_ids, "
        "needs_retest, assigned_skills, writing_not_applicable_at, "
        "listening_submitted_at, reading_submitted_at, writing_submitted_at",
    ).eq("mock_exam_id", str(mock_exam_id)).neq("status", "void").execute().data or []
    if not sittings:
        return []
    # One exam read for the whole class: retest_skills applies _required_skills'
    # rule per sitting without its two queries per row.
    if exam is None:
        exam_rows = supabase_admin.table("mock_exams").select(
            _REQUIRED_SKILLS_EXAM_COLS,
        ).eq("id", str(mock_exam_id)).limit(1).execute().data or []
        exam = exam_rows[0] if exam_rows else None

    def _load_attempts(table: str, col: str) -> dict:
        ids = [s[col] for s in sittings if s.get(col)]
        if not ids:
            return {}
        rows = supabase_admin.table(table).select(
            "id, status, score, band_estimate, grading_details",
        ).in_("id", ids).execute().data or []
        return {r["id"]: r for r in rows}

    l_by_id = _load_attempts("listening_test_attempts", "listening_attempt_id")
    r_by_id = _load_attempts("reading_test_attempts", "reading_attempt_id")

    reviews = supabase_admin.table("mock_exam_reviews").select(
        # ai_draft/final_bands feed the roster's Writing band (see _writing_band):
        # the column showed word counts only, so the examiner had to open every
        # row to see a band Listening/Reading already show inline.
        # per_skill_notes: _retest_skills' live-assessment stamp, with ai_draft.
        "id, sitting_id, status, claimed_by, ai_draft, final_bands, retest_flags, "
        "per_skill_notes",
    ).in_("sitting_id", [s["id"] for s in sittings]).execute().data or []
    reviews = _strip_unreviewed_writing_drafts(
        reviews,
        {str(s["id"]): s for s in sittings if isinstance(s, dict) and s.get("id")},
    )
    review_by_sitting = {rv["sitting_id"]: rv for rv in reviews}
    released_sittings = [
        s for s in sittings
        if (review_by_sitting.get(s["id"]) or {}).get("status") == "released"
    ]
    undelivered = _undelivered_reviewed_essays(released_sittings)
    incomplete_ids = {
        s["id"] for s in released_sittings
        if _sitting_still_locked(s)
        or {str(s.get("essay_task1_id")), str(s.get("essay_task2_id"))} & undelivered
    }

    names = resolve_display_names(s.get("user_id") for s in sittings)

    essay_ids = sorted({
        str(eid)
        for s in sittings
        for eid in (s.get("essay_task1_id"), s.get("essay_task2_id"))
        if eid
    })
    essay_by_id: Optional[dict] = None
    roster_labels: Optional[dict[str, str]] = writing_labels
    if exam is not None:
        try:
            if essay_ids:
                essay_rows = supabase_admin.table("writing_essays").select(
                    "id, status, grading_skipped_at, task_type, essay_text, word_count",
                ).in_("id", essay_ids).execute().data or []
                essay_by_id = {str(r["id"]): r for r in essay_rows if r.get("id") is not None}
            else:
                essay_by_id = {}
            if roster_labels is None:
                roster_labels = mock_exam_service.exam_writing_labels(exam)
        except Exception:  # noqa: BLE001 — fail-safe null keeps roster loading
            logger.warning("[mock-review] roster writing status read failed exam=%s", mock_exam_id, exc_info=True)
            essay_by_id = None

    def _writing_band(rv: dict) -> tuple:
        """The roster's Writing band + whether it is CONFIRMED, as (band, is_final).

        Two very different numbers can live here and the caller must be able to
        tell them apart — rendering a suggestion as a settled band would show the
        examiner a score nobody confirmed:
          - final_bands.writing        → the examiner's confirmed band
          - ai_draft.writing.band      → the suggestion synced from the two graded
                                         essays (sync_writing_band_for_essay)
        Confirmed wins; absent both, there is no band yet (None, False).
        """
        final = (rv.get("final_bands") or {}).get("writing")
        if final is not None:
            return _coerce_band(final), True
        draft = ((rv.get("ai_draft") or {}).get("writing") or {}).get("band")
        if draft is not None:
            return _coerce_band(draft), False
        return None, False

    raw_exam = mock_exam_service.exam_reports_raw_scores(exam)

    def _lr(attempt: Optional[dict], released: bool) -> dict:
        # max mirrors the review endpoints' own derivation (len grading_details).
        if not attempt:
            return {"score": None, "max": None, "band": None}
        return {
            "score": attempt.get("score"),
            "max":   len(attempt.get("grading_details") or []) or None,
            "band":  None if raw_exam and not released else attempt.get("band_estimate"),
        }

    out = []
    for s in sittings:
        ws = s.get("writing_submission") or {}
        rv = review_by_sitting.get(s["id"]) or {}
        _wb = _writing_band(rv)
        _marked = bool(s.get("writing_not_applicable_at"))
        _na_eligible = False
        if not _marked and not rv.get("id") and exam:
            _la = l_by_id.get(s.get("listening_attempt_id")) or {}
            _ra = r_by_id.get(s.get("reading_attempt_id")) or {}
            _na_eligible = (
                mock_exam_service.writing_na_speaking_refusal(exam) is None
                and mock_exam_service.writing_na_ineligibility(
                    s, exam,
                    {"listening": _la.get("status"), "reading": _ra.get("status")},
                ) is None
            )
        _writing_pending: Optional[list[dict]] = None
        if exam is not None and essay_by_id is not None:
            try:
                _unf = _writing_unfinished_tasks(
                    s["id"],
                    sitting=s,
                    exam=exam,
                    essay_by_id=essay_by_id,
                    writing_labels=roster_labels,
                )
                _writing_pending = _unf["pending_items"]
            except Exception:  # noqa: BLE001 — fail-safe null keeps roster loading
                logger.warning("[mock-review] roster writing pending check failed sitting=%s", s.get("id"), exc_info=True)
                _writing_pending = None
        out.append({
            "sitting_id":     s["id"],
            "band_mismatches": _band_mismatches(_without_lr_bands(rv) if raw_exam else rv),
            "writing_not_applicable": _marked,
            "writing_na_eligible":    _na_eligible,
            "writing_pending":        _writing_pending,
            "review_id":      rv.get("id"),
            "student_name":   names.get(s.get("user_id"), "—"),
            "sitting_status": s.get("status"),
            "listening":      _lr(l_by_id.get(s.get("listening_attempt_id")), rv.get("status") == "released"),
            "reading":        _lr(r_by_id.get(s.get("reading_attempt_id")), rv.get("status") == "released"),
            "writing": {
                "task1_wc":       (ws.get("task1") or {}).get("word_count"),
                "task2_wc":       (ws.get("task2") or {}).get("word_count"),
                "task1_essay_id": s.get("essay_task1_id"),
                "task2_essay_id": s.get("essay_task2_id"),
                "band":           _wb[0],
                "band_is_final":  _wb[1],
            },
            # band: final nếu đã chốt, không thì bản nhập từ bài chấm trực tiếp
            # (ai_draft.speaking) — cột S từng chỉ đếm bản ghi nền tảng, nên 13
            # band Speaking chấm trực tiếp đã lưu mà bảng lớp vẫn hiện "—".
            "speaking":       {
                "count": len(s.get("speaking_session_ids") or []),
                "band": ((rv.get("final_bands") or {}).get("speaking")
                         if (rv.get("final_bands") or {}).get("speaking") is not None
                         else _draft_band_value((rv.get("ai_draft") or {}).get("speaking"))),
                # phân biệt band ĐÃ CHỐT với nháp — cột Writing đã giữ đúng
                # ranh giới này, cột Speaking không được xoá nó (Codex #873)
                "band_is_final": (rv.get("final_bands") or {}).get("speaking") is not None,
            },
            "review_status":  rv.get("status"),
            # Published, but the learner cannot see all of it: release again.
            "release_incomplete": s["id"] in incomplete_ids,
            "claimed":        bool(rv.get("claimed_by")),
            "needs_retest":   bool(s.get("needs_retest")),
            # Which skills the admin decided the student must retake. Distinct
            # from needs_retest above: that one gates Writing bulk-grade, this is
            # the per-skill record the roster's picker reads and writes.
            # Only the true ones; retest_skills below says which boxes exist.
            "retest_flags":   {k: bool(v) for k, v in (rv.get("retest_flags") or {}).items() if v},
            # The skills the picker may tick for THIS sitting — the same
            # _retest_skills rule the write path enforces (422 otherwise), so
            # the console disables the rest instead of offering a box the
            # backend refuses (PC-J146: a Reading-only retake showed L/W/S).
            "retest_skills":  list(_retest_skills(
                rv, _required_skills_for(exam, s) if exam else _SKILLS,
            )),
        })
    out.sort(key=lambda r: (r["student_name"] or "").lower())
    return out
