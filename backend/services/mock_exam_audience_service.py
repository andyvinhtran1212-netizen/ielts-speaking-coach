"""Who sits a mock exam (MOCKORG-0086 plan 5.5, G09-T31 PR1).

``mock_exam_audiences`` (migration 445) holds one row per (exam, student,
purpose). Classes, single learners and (later) saved groups add up into it;
the first source that brought a learner in is kept. Adding a class snapshots
its roster at that moment (Q12 default); "Cập nhật theo lớp" re-reads the
classes already on the list and adds only the learners who joined since (Q12
button, approved separately 23/11 11:14Z).

Everything here sits behind the runtime flag ``mock_exam_audiences`` (default
off): 445 is not applied anywhere yet, so with the flag off nothing reads or
writes the table and the old cohort/assignment paths are unchanged.

Dual write (plan 5.5 point 3): on a self-paced exam the list is mirrored into
``mock_exam_assignments`` through the existing assignment service when the
exam is scheduled, and on every change after that, so the current learner
path keeps working until G08-T22 reads audiences directly.
"""
from __future__ import annotations

import logging
from datetime import datetime, timezone
from typing import Any, Iterable, Optional
from uuid import UUID

from database import supabase_admin
from services import class_membership_service as membership
from services import mock_exam_assignment_service as assign_svc
from services import mock_exam_modes
from services import mock_exam_service as exam_svc
from services import runtime_flags

logger = logging.getLogger(__name__)

FLAG = "mock_exam_audiences"
LEARNER_GATE_FLAG = "mock_exam_audiences_learner"
ALL_SKILLS = ("listening", "reading", "writing", "speaking")
# Skills the self-paced assignment path can serve (no Speaking, see
# mock_exam_assignment_service).
_ASSIGNABLE = ("listening", "reading", "writing")
_TABLE = "mock_exam_audiences"
_COLUMNS = ("id, exam_id, user_id, student_id, source_kind, source_cohort_id, source_group_id, "
            "skills, selected, excluded_reason, open_from, open_until, purpose, added_at")
_ID_CHUNK = 100


class AudienceError(Exception):
    """A refusal with a stable code for the API (status picked by the router)."""

    def __init__(self, code: str, message: str, *, status: int = 422, **extra: Any):
        super().__init__(message)
        self.code, self.message, self.status, self.extra = code, message, status, extra


def enabled() -> bool:
    # A flag lookup error disables: the table may not exist (445 unapplied).
    return runtime_flags.is_enabled(FLAG, default=False, on_error=False)


def learner_gate_enabled() -> bool:
    return runtime_flags.is_enabled(LEARNER_GATE_FLAG, default=False, on_error=False)


def _require_enabled() -> None:
    if not enabled():
        raise AudienceError("audiences_disabled",
                            "Danh sách người thi mới chưa bật (cờ mock_exam_audiences).",
                            status=409)


def _uuid(value: Any) -> str:
    try:
        return str(UUID(str(value)))
    except (TypeError, ValueError, AttributeError):
        raise AudienceError("invalid_id", f"Mã không hợp lệ: {value!r}.") from None


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def exam_skills(exam: dict) -> list[str]:
    """The exam's skills in fixed order; NULL means all four (as before 445)."""
    chosen = set(exam.get("skills") or ALL_SKILLS)
    return [s for s in ALL_SKILLS if s in chosen]


def _load_exam(exam_id: str) -> dict:
    exam = exam_svc.get_published_exam_by_id(exam_id)
    if not exam:
        raise AudienceError("not_found", "Không tìm thấy kỳ thi.", status=404)
    if exam.get("status") == "archived":
        raise AudienceError("exam_locked", "Kỳ thi đã lưu trữ, không sửa người thi được.",
                            status=409)
    return exam


def _rows(exam_id: str) -> list[dict]:
    return membership._paged(lambda: supabase_admin.table(_TABLE).select(_COLUMNS)
                             .eq("exam_id", exam_id).eq("purpose", "main"))


def _students(ids: Iterable[str]) -> dict[str, dict]:
    ids = list(dict.fromkeys(str(i) for i in ids if i))
    out: dict[str, dict] = {}
    for offset in range(0, len(ids), _ID_CHUNK):
        chunk = ids[offset:offset + _ID_CHUNK]
        for row in membership._paged(lambda c=chunk: supabase_admin.table("students")
                                     .select("id, user_id, full_name").in_("id", c)):
            out[str(row["id"])] = row
    return out


def _cohort_labels(ids: Iterable[str]) -> dict[str, str]:
    ids = [i for i in dict.fromkeys(str(i) for i in ids if i)]
    if not ids:
        return {}
    rows = supabase_admin.table("cohorts").select("id, name").in_("id", ids).execute().data or []
    return {str(r["id"]): r.get("name") or "" for r in rows}


def _cohort_roster(cohort_id: str) -> list[dict]:
    return membership.active_students_for_cohort(supabase_admin, cohort_id,
                                                 "id, user_id, full_name")


def _new_row(exam: dict, student: dict, *, kind: str, cohort_id: Optional[str],
             actor_id: str, window: dict) -> dict:
    has_account = bool(student.get("user_id"))
    return {
        "exam_id": str(exam["id"]),
        "user_id": str(student["user_id"]) if has_account else None,
        "student_id": str(student["id"]),
        "source_kind": kind,
        "source_cohort_id": cohort_id if kind == "cohort" else None,
        "source_group_id": None,
        "skills": exam_skills(exam),
        "selected": has_account,
        "excluded_reason": None if has_account else "no_account",
        "open_from": window.get("open_from"),
        "open_until": window.get("open_until"),
        "purpose": "main",
        "added_by": actor_id,
    }


def _shape(rows: list[dict]) -> dict:
    students = _students(r["student_id"] for r in rows)
    labels = _cohort_labels(r.get("source_cohort_id") for r in rows)
    items = []
    for r in rows:
        st = students.get(str(r["student_id"])) or {}
        kind = r.get("source_kind")
        cid = str(r.get("source_cohort_id") or "")
        items.append({
            "user_id": r.get("user_id"),
            "student_id": r["student_id"],
            "name": st.get("full_name") or "—",
            "cohort": labels.get(cid) if cid else None,
            "source": {"kind": kind,
                       # A deleted class leaves the row as a snapshot (445).
                       "label": (labels.get(cid) if cid else "Lớp đã xoá") if kind == "cohort" else
                       ("Học viên lẻ" if kind == "learner" else "Nhóm")},
            "skills": list(r.get("skills") or []),
            "selected": bool(r.get("selected")),
            "excluded_reason": r.get("excluded_reason"),
            "open_from": r.get("open_from"),
            "open_until": r.get("open_until"),
        })
    items.sort(key=lambda i: (i["name"] or "").casefold())
    # practice_overlap (T32 warning) is not computed in this PR: None, not [],
    # so the page cannot read "nobody overlaps".
    return {"items": items, "practice_overlap": None}


def get_audience(exam_id: str) -> dict:
    _require_enabled()
    exam_id = _uuid(exam_id)
    exam = exam_svc.get_published_exam_by_id(exam_id)
    if not exam:
        raise AudienceError("not_found", "Không tìm thấy kỳ thi.", status=404)
    return _shape(_rows(exam_id))


def _window(raw: Optional[dict]) -> dict:
    if not raw:
        return {}
    # Only the bounds sent are written: sending open_from alone keeps each
    # row's open_until.
    out = {k: raw[k] for k in ("open_from", "open_until") if raw.get(k) is not None}
    f, u = assign_svc._parse_ts(out.get("open_from")), assign_svc._parse_ts(out.get("open_until"))
    if f and u and u < f:
        raise AudienceError("invalid_window", "Khoảng mở không hợp lệ: 'đóng lúc' sớm hơn 'mở từ'.")
    return out


def update_audience(exam_id: str, body: dict, actor_id: str) -> dict:
    """Apply one PATCH: add classes / learners, refresh classes, set rows, window.

    Validates everything, including every rule the assignment mirror enforces,
    before the first write, so a refused request changes nothing. Returns the
    audience as GET does; on a published self-paced exam it adds
    ``mirror_failed``, true when the list was stored but writing it into
    ``mock_exam_assignments`` failed or an opened sitting could not be
    refreshed (re-send the PATCH to retry), plus ``mirror_locked`` /
    ``mirror_refresh_failed`` (see ``_mirror_outcome``)."""
    _require_enabled()
    exam_id = _uuid(exam_id)
    exam = _load_exam(exam_id)
    if body.get("add_group_ids"):
        raise AudienceError("groups_unavailable",
                            "Nhóm đã lưu chưa có trên hệ thống này (G09-T25, migration 443).")
    skills_allowed = set(exam_skills(exam))
    window = _window(body.get("window"))
    existing = {str(r["student_id"]): r for r in _rows(exam_id)}

    # 1. Who to add, first source wins (classes in the order sent, then learners).
    additions: dict[str, dict] = {}
    cohort_ids = [_uuid(c) for c in body.get("add_cohort_ids") or []]
    refresh = [str(r["source_cohort_id"]) for r in existing.values()
               if r.get("source_kind") == "cohort" and r.get("source_cohort_id")] \
        if body.get("refresh_cohorts") else []
    for cid in list(dict.fromkeys(cohort_ids + refresh)):
        for st in _cohort_roster(cid):
            sid = str(st["id"])
            if sid not in existing and sid not in additions:
                additions[sid] = _new_row(exam, st, kind="cohort", cohort_id=cid,
                                          actor_id=actor_id, window=window)
    learner_ids = [_uuid(s) for s in body.get("add_student_ids") or []]
    found = _students(learner_ids)
    missing = [s for s in learner_ids if s not in found]
    if missing:
        raise AudienceError("student_not_found", "Không tìm thấy học viên.", missing=missing)
    for sid in learner_ids:
        if sid not in existing and sid not in additions:
            additions[sid] = _new_row(exam, found[sid], kind="learner", cohort_id=None,
                                      actor_id=actor_id, window=window)

    # 2. An account linked since the row was added: the row snapshots
    # user_id=NULL, and neither re-adding nor "Cập nhật theo lớp" touches an
    # existing row, so read the current link and store it (the source stays)
    # before any selection is judged (Codex P2 on e0186cf3).
    links: dict[str, dict] = {}
    unlinked = [sid for sid, r in existing.items() if not r.get("user_id")]
    if unlinked:
        for sid, st in _students(unlinked).items():
            if st.get("user_id"):
                links[sid] = {"user_id": str(st["user_id"]), "excluded_reason": None}
                existing[sid] = {**existing[sid], **links[sid]}

    # 3. Row edits, keyed by student_id (rows without an account have no user_id).
    by_user = {str(r["user_id"]): sid for sid, r in {**existing, **additions}.items()
               if r.get("user_id")}
    edits: dict[str, dict] = {}
    for item in body.get("set") or []:
        sid = str(item.get("student_id") or "") or by_user.get(str(item.get("user_id") or ""))
        sid = _uuid(sid) if sid else None
        row = (existing.get(sid) or additions.get(sid)) if sid else None
        if row is None:
            raise AudienceError("not_in_audience", "Người này chưa có trong danh sách.",
                                user_id=item.get("user_id"), student_id=item.get("student_id"))
        change: dict = {}
        if item.get("skills") is not None:
            skills = [s for s in ALL_SKILLS if s in set(item["skills"])]
            if not skills or set(item["skills"]) - skills_allowed:
                raise AudienceError("skills_not_in_exam",
                                    "Kỹ năng của mỗi người phải nằm trong kỹ năng của kỳ thi (ít nhất một).",
                                    student_id=sid)
            change["skills"] = skills
        if item.get("selected") is not None:
            if item["selected"] and not row.get("user_id"):
                raise AudienceError("no_account", "Học viên chưa có tài khoản nên không chọn được.",
                                    student_id=sid)
            change["selected"] = bool(item["selected"])
        if change:
            edits[sid] = change
    for sid, change in edits.items():
        if sid in additions:
            additions[sid].update(change)

    # 4. Until G08 reads audiences at the room door, only the exam's own class
    # can enter a live room. schedule() refuses outside learners; a published
    # live exam must not gain one through this PATCH either (Codex P2), or the
    # monitor would list someone create_sitting() turns away. Only learners
    # this request newly selects are judged, so an unrelated edit still works
    # after someone leaves the class.
    if (mock_exam_modes.is_live(exam.get("exam_mode")) and exam.get("status") == "published"
            and not learner_gate_enabled()):
        newly = [sid for sid, row in {**existing, **additions}.items()
                 if {**row, **edits.get(sid, {})}.get("selected")
                 and not (sid in existing and existing[sid].get("selected"))]
        if newly:
            roster = {str(st["id"]) for st in _cohort_roster(str(exam["cohort_id"]))} \
                if exam.get("cohort_id") else set()
            outside = [sid for sid in newly if sid not in roster]
            if outside:
                raise AudienceError("learner_gate_not_ready", _LEARNER_GATE_MESSAGE,
                                    outside=len(outside))

    # 5. Self-paced pre-checks for the mirror, so a refusal writes nothing.
    # A draft is not mirrored (learners only see published exams); schedule()
    # mirrors the whole list once, right before publishing.
    mirror = (mock_exam_modes.is_self_paced(exam.get("exam_mode"))
              and exam.get("status") == "published")
    if mirror:
        prospective = []
        for sid, row in {**existing, **additions}.items():
            merged = {**row, **edits.get(sid, {}), **window}
            if merged.get("selected") and merged.get("user_id"):
                prospective.append(merged)
        _precheck_mirror(exam, prospective)

    # 6. Writes.
    for sid, link in links.items():
        supabase_admin.table(_TABLE).update(link).eq("id", existing[sid]["id"]).execute()
    if additions:
        supabase_admin.table(_TABLE).insert(list(additions.values())).execute()
    for sid, change in edits.items():
        if sid in existing:
            supabase_admin.table(_TABLE).update(change).eq("id", existing[sid]["id"]).execute()
    if window:
        supabase_admin.table(_TABLE).update(window).eq("exam_id", exam_id) \
            .eq("purpose", "main").execute()
    rows = _rows(exam_id)
    _keep_cohort_pointer(exam, cohort_ids)
    mirror_error = None
    mirror_result: dict = {}
    if mirror:
        # Un-assign learners this request deselects, and learners whose
        # assignable skills this request empties (e.g. Speaking only). A
        # deselect counts even when the stored row is already unselected: that
        # is a re-sent PATCH after a failed mirror, and the un-assign it asked
        # for may not have happened yet (HOLD #2565 P1). Rows the request does
        # not name are never released, so a legacy assignment stays.
        released = {str(existing[sid]["user_id"]) for sid, ch in edits.items()
                    if sid in existing and existing[sid].get("user_id")
                    and (ch.get("selected") is False
                         or (existing[sid].get("selected") and "skills" in ch
                             and not set(ch["skills"]) & set(_ASSIGNABLE)))}
        try:
            mirror_result = _mirror_assignments(exam, rows, actor_id, released)
        except Exception as exc:  # noqa: BLE001
            # The audience is already written (PostgREST has no transaction
            # across these calls). Every rule assign() enforces was checked
            # above, so this is an I/O failure: report it truthfully with the
            # list as stored instead of an error that implies nothing changed.
            # Re-sending the same PATCH re-runs the idempotent mirror.
            logger.exception("[audience] assignment mirror failed exam=%s", exam_id)
            mirror_error = str(exc)[:200]
    logger.info("mock_exam_audience_update exam=%s added=%d edited=%d window=%s mirror_failed=%s",
                exam_id, len(additions), len(edits), bool(window), bool(mirror_error))
    out = _shape(rows)
    if mirror:
        out.update(_mirror_outcome(mirror_result))
        out["mirror_failed"] = mirror_error is not None or bool(out["mirror_refresh_failed"])
    return out


def _mirror_outcome(result: Optional[dict]) -> dict:
    """What assign() could not carry onto a sitting already opened (Codex P2).

    ``mirror_locked``: the learner's clock has started, so the sitting keeps
    its old skills and window on purpose. ``mirror_refresh_failed``: the
    sitting could not be read or updated, so what that learner now sits is
    unknown; re-sending the PATCH retries. Both list user ids."""
    result = result or {}
    return {"mirror_locked": [str(u) for u in result.get("locked") or []],
            "mirror_refresh_failed": [str(u) for u in result.get("refresh_failed") or []]}


def _precheck_mirror(exam: dict, rows: list[dict]) -> None:
    """Run assign()'s own refusals before anything is written (CR R2)."""
    servable = set(assign_svc.servable_skills(exam))
    from services.mock_exam_service import writing_tasks_set
    new_writing: list[str] = []
    if not writing_tasks_set(exam) and any(
        "writing" in (r.get("skills") or ()) and r.get("user_id") for r in rows
    ):
        existing = assign_svc._existing_assignment_skills(exam["id"])
        new_writing = assign_svc.missing_new_writing_users(exam, rows, existing)
    new_writing_set = set(new_writing)
    for row in rows:
        assignable = [s for s in row.get("skills") or [] if s in _ASSIGNABLE]
        if not assignable:
            continue
        uid_str = str(row.get("user_id") or "")
        if set(assignable) - servable:
            raise AudienceError("skill_not_servable",
                                "Kỳ thi chưa có đề cho một kỹ năng đã chọn.",
                                student_id=row.get("student_id"))
        if uid_str and uid_str in new_writing_set:
            raise AudienceError(
                "skill_not_servable",
                str(assign_svc.unservable_skill_error(exam, exam.get("id"), {"writing": new_writing})),
                student_id=row.get("student_id"),
            )
        try:
            assign_svc._validate_window(row.get("open_from"), row.get("open_until"))
        except assign_svc.InvalidWindowError as exc:
            raise AudienceError("window_required" if not row.get("open_until")
                                else "invalid_window", str(exc),
                                student_id=row.get("student_id")) from exc


def _keep_cohort_pointer(exam: dict, added_cohorts: list[str]) -> None:
    """plan 5.5 point 3: ``mock_exams.cohort_id`` stays, set to the first class."""
    if exam.get("cohort_id") or not added_cohorts:
        return
    supabase_admin.table("mock_exams").update({"cohort_id": added_cohorts[0]}) \
        .eq("id", str(exam["id"])).is_("cohort_id", "null").execute()


def _mirror_assignments(exam: dict, rows: list[dict], actor_id: str,
                        deselected: set[str]) -> dict:
    """Dual write into mock_exam_assignments for a self-paced exam.

    Every selected row is upserted (idempotent per user). Only learners this
    request deselected or emptied are un-assigned: an assignment made through the old
    ``/assignments`` path before the exam had audience rows is left alone.
    Un-assigning voids a sitting already opened, exactly as the existing
    "gỡ giao" does."""
    exam_id = str(exam["id"])
    wanted = {str(r["user_id"]): r for r in rows if r.get("selected") and r.get("user_id")}
    upserts = [{"user_id": uid,
                "skills": [s for s in r.get("skills") or [] if s in _ASSIGNABLE],
                "open_from": r.get("open_from"), "open_until": r.get("open_until")}
               for uid, r in wanted.items()]
    upserts = [u for u in upserts if u["skills"]]
    result: dict = {}
    if upserts:
        if any(not u["open_until"] for u in upserts):
            raise AudienceError("window_required",
                                "Kỳ làm trong khoảng thời gian cần có 'đóng lúc' trước khi giao.")
        try:
            result = assign_svc.assign(exam_id, upserts, created_by=actor_id) or {}
        except (assign_svc.InvalidWindowError, assign_svc.UnservableSkillError) as exc:
            raise AudienceError("assignment_refused", str(exc)) from exc
    for uid in deselected - {u["user_id"] for u in upserts}:
        _release(exam_id, uid, actor_id)
    return result


def _release(exam_id: str, user_id: str, actor_id: str) -> None:
    """Un-assign one learner and make sure no sitting of theirs stays open.

    ``assign_svc.remove()`` deletes the assignment first and then voids open
    sittings; if a void fails it raises after the assignment is already gone.
    On the re-sent PATCH ``remove()`` then finds no assignment and is a no-op,
    so the sitting would stay open while the API reports success. Finish that
    revoke here: with no assignment left, any open sitting of this learner on
    this exam is voided, and a failure raises so ``mirror_failed`` stays true.
    Only learners the request itself deselected or emptied reach this."""
    assign_svc.remove(exam_id, user_id, admin_id=actor_id)
    if (supabase_admin.table("mock_exam_assignments").select("id")
            .eq("exam_id", exam_id).eq("user_id", user_id).limit(1).execute().data or []):
        return
    open_rows = (supabase_admin.table("mock_exam_sittings").select("id")
                 .eq("mock_exam_id", exam_id).eq("user_id", user_id)
                 .not_.in_("status", ["released", "void"]).execute().data or [])
    for row in open_rows:
        exam_svc.void_sitting(row["id"], actor_id or "system",
                              reason="Gỡ khỏi danh sách được gán bài test lại.")


# ── Schedule (FR-144) ───────────────────────────────────────────────────────

_CONTENT_COL = {"listening": "listening_test_id", "reading": "reading_test_id"}


def schedule_missing(exam: dict, rows: list[dict]) -> list[str]:
    """What still blocks "Lên lịch", as stable codes the page words."""
    missing: list[str] = []
    skills = exam_skills(exam)
    for skill in skills:
        col = _CONTENT_COL.get(skill)
        if col and not exam.get(col):
            missing.append(f"{skill}_paper")
        if skill == "writing" and not (exam.get("writing_task1_prompt_id")
                                       or exam.get("writing_task2_prompt_id")):
            missing.append("writing_paper")
        if skill == "speaking" and not exam.get("speaking_topic_set"):
            missing.append("speaking_paper")
    timed = tuple(s for s in ("listening", "reading", "writing") if s in skills
                  and f"{s}_paper" not in missing)
    if timed and exam_svc._exam_content_readiness_issues(exam, timed):
        missing.append("paper_not_ready")
    if not any(r.get("selected") for r in rows):
        missing.append("audience")
    if mock_exam_modes.is_live(exam.get("exam_mode")):
        if not exam.get("starts_at"):
            missing.append("starts_at")
    elif not all(r.get("open_until") for r in rows if r.get("selected")):
        # Self-paced windows live on each person's row (the PATCH window sets
        # them all); the assignment mirror needs an end for every one.
        missing.append("window")
    return missing


_LEARNER_GATE_MESSAGE = ("Kỳ thi cùng giờ có người ngoài lớp chính chưa lên lịch được "
                         "cho tới khi cổng vào phòng của học viên đọc danh sách mới.")


def schedule(exam_id: str, actor_id: str) -> dict:
    _require_enabled()
    exam_id = _uuid(exam_id)
    exam = _load_exam(exam_id)
    rows = _rows(exam_id)
    missing = schedule_missing(exam, rows)
    if missing:
        raise AudienceError("not_ready", "Chưa lên lịch được.", missing=missing)
    if mock_exam_modes.is_live(exam.get("exam_mode")) and not learner_gate_enabled():
        # Until G08 reads audiences at the room door, only the exam's own class
        # can enter a live room (tasks.md T31 "Vướng mắc").
        roster = {str(s["id"]) for s in _cohort_roster(str(exam["cohort_id"]))} \
            if exam.get("cohort_id") else set()
        outside = [r["student_id"] for r in rows if r.get("selected")
                   and str(r["student_id"]) not in roster]
        if outside:
            raise AudienceError("learner_gate_not_ready", _LEARNER_GATE_MESSAGE,
                                outside=len(outside))
    if mock_exam_modes.is_self_paced(exam.get("exam_mode")):
        _precheck_mirror(exam, [r for r in rows if r.get("selected") and r.get("user_id")])
    # Prepare Writing content before mirroring assignments so a 503 never leaves
    # assignment rows that block changing exam_mode on the draft.
    exam_svc.require_writing_content_prepared(
        exam,
        exam_id=exam_id,
        prior_status=str(exam.get("status") or "draft"),
    )
    if mock_exam_modes.is_self_paced(exam.get("exam_mode")):
        mirror_result = _mirror_assignments(exam, rows, actor_id, set())
    else:
        mirror_result = None
    exam_svc.admin_update_exam(exam_id, {"status": "published"}, actor_id)
    logger.info("mock_exam_schedule exam=%s selected=%d", exam_id,
                sum(1 for r in rows if r.get("selected")))
    # Notifications to the selected learners (GOI-11) are not sent in this PR.
    out = {"status": "published", "selected": sum(1 for r in rows if r.get("selected"))}
    if mirror_result is not None:
        out.update(_mirror_outcome(mirror_result))
    return out


# ── Monitor roster ──────────────────────────────────────────────────────────


def expected_roster(exam: dict) -> tuple[Optional[dict], str]:
    """(roster, source) for ``admin_live_monitor``.

    ``(None, "legacy")`` when the flag is off or the exam has no audience row
    yet: the old cohort/assignment roster is used, so an old one-class exam
    reads exactly as before. ``(None, "fallback_error")`` when the audience
    read failed: the old roster is shown, and the monitor reports the source so
    the console never presents it as the real list. Keys match
    ``mock_exam_service._expected_roster``."""
    if not enabled():
        return None, "legacy"
    try:
        all_rows = _rows(str(exam["id"]))
        if not all_rows:
            return None, "legacy"
        rows = [r for r in all_rows if r.get("selected")]
        students = _students(r["student_id"] for r in rows)
    except Exception:  # noqa: BLE001
        logger.exception("[audience] roster lookup failed exam=%s", exam.get("id"))
        return None, "fallback_error"
    out: dict = {}
    for r in rows:
        uid = r.get("user_id")
        key = str(uid) if uid else f"student:{r['student_id']}"
        out[key] = {"user_id": str(uid) if uid else None,
                    "name": (students.get(str(r["student_id"])) or {}).get("full_name"),
                    "skills": list(r.get("skills") or []),
                    "open_until": r.get("open_until")}
    return out, "audiences"
