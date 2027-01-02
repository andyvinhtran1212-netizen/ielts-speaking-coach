"""routers/admin_instructors.py — W-8-core admin oversight metrics.

Admin-only aggregate: per-instructor #students / #graded / #regraded / token+cost.
Admin is the super-tenant here — this is a DIRECT aggregate (no per-instructor
scoping needed). The per-instructor DRILL-DOWN is NOT a new endpoint: the admin
re-uses /instructor/* with ?as_instructor=X (the single audited impersonation
override in routers.instructor._me).

Owner-derivation REUSES services.instructor_access.instructor_owned_essay_ids so
the metrics can never drift from what the accessor actually scopes (2-branch:
assignment.assigned_by=X ∪ student.instructor_id=X).

⚠ token/cost come from writing_feedback (tokens_input/tokens_output/cost_usd) —
writing grading does NOT write ai_usage_logs (§0b⑤), so that source would be empty.
"""

from __future__ import annotations

import asyncio

from fastapi import APIRouter, Header

from database import supabase_admin
from routers.admin import require_admin

router = APIRouter(prefix="/admin/instructors", tags=["admin"])


_IN_CHUNK = 100


def _chunks(items: list[str], size: int = _IN_CHUNK):
    for i in range(0, len(items), size):
        yield items[i:i + size]


@router.get("")
async def list_instructor_metrics(authorization: str | None = Header(None)):
    """Per-instructor oversight metrics. Admin-only (direct aggregate).

    Mục 857 · D-1091: batched across all instructors with chunked IN filters
    and full pagination (no N+1 per instructor, no 1,000-row truncation),
    matching instructor_owned_essay_ids 2-branch derivation verbatim."""
    from services.supabase_paging import fetch_all
    from services.writing_self_practice import filter_committed_essays, is_missing_column_error

    await require_admin(authorization)

    def _load() -> list[dict]:
        instructors = fetch_all(
            lambda: (
                supabase_admin.table("users")
                .select("id, email, display_name")
                .eq("role", "instructor")
                .order("id")
            )
        )
        if not instructors:
            return []

        inst_ids = [str(ins["id"]) for ins in instructors]

        # #students per instructor (direct column-owner count), batched.
        student_count: dict[str, int] = {}
        student_owner: dict[str, str] = {}
        for chunk in _chunks(inst_ids):
            for s in fetch_all(
                lambda c=chunk: supabase_admin.table("students").select("id, instructor_id").in_("instructor_id", c).order("id")
            ):
                owner = str(s.get("instructor_id") or "")
                if owner:
                    student_count[owner] = student_count.get(owner, 0) + 1
                    student_owner[str(s["id"])] = owner

        # #prompts per instructor (created_by), batched.
        prompt_count: dict[str, int] = {}
        for chunk in _chunks(inst_ids):
            for p in fetch_all(
                lambda c=chunk: supabase_admin.table("writing_prompts").select("id, created_by").in_("created_by", c).order("id")
            ):
                owner = str(p.get("created_by") or "")
                if owner:
                    prompt_count[owner] = prompt_count.get(owner, 0) + 1

        # Owned essays — EXACT 2-branch derivation of instructor_owned_essay_ids:
        # (a) writing_assignments.assigned_by = X → .essay_id
        # (b) writing_essays.student_id ∈ students(instructor_id = X) and not is_self_practice
        # (no deleted_at filter, matching instructor_owned_essay_ids verbatim).
        owned_by_inst: dict[str, set[str]] = {iid: set() for iid in inst_ids}
        for chunk in _chunks(inst_ids):
            for a in fetch_all(
                lambda c=chunk: (
                    supabase_admin.table("writing_assignments")
                    .select("essay_id, assigned_by")
                    .in_("assigned_by", c)
                    .order("id")
                )
            ):
                eid = a.get("essay_id")
                owner = str(a.get("assigned_by") or "")
                if eid and owner in owned_by_inst:
                    owned_by_inst[owner].add(str(eid))

        def _select_student_essays(chunk: list[str]) -> list[dict]:
            try:
                return fetch_all(
                    lambda: (
                        supabase_admin.table("writing_essays")
                        .select("id, student_id, is_self_practice")
                        .in_("student_id", chunk)
                        .order("id")
                    )
                )
            except Exception as exc:
                if not is_missing_column_error(exc, "is_self_practice"):
                    raise
                return fetch_all(
                    lambda: (
                        supabase_admin.table("writing_essays")
                        .select("id, student_id")
                        .in_("student_id", chunk)
                        .order("id")
                    )
                )

        for chunk in _chunks(sorted(student_owner.keys())):
            for r in _select_student_essays(chunk):
                if r.get("id") and not r.get("is_self_practice"):
                    owner = student_owner.get(str(r.get("student_id") or ""))
                    if owner and owner in owned_by_inst:
                        owned_by_inst[owner].add(str(r["id"]))

        all_owned_ids = sorted({eid for s in owned_by_inst.values() for eid in s})

        def _select_essay_metrics(chunk: list[str]) -> list[dict]:
            try:
                return fetch_all(
                    lambda: (
                        supabase_admin.table("writing_essays")
                        .select("id, status, regrade_count, self_practice_committed")
                        .in_("id", chunk)
                        .order("id")
                    )
                )
            except Exception as exc:
                if not is_missing_column_error(exc, "self_practice_committed"):
                    raise
                return fetch_all(
                    lambda: (
                        supabase_admin.table("writing_essays")
                        .select("id, status, regrade_count")
                        .in_("id", chunk)
                        .order("id")
                    )
                )

        all_essay_rows: dict[str, dict] = {}
        for chunk in _chunks(all_owned_ids):
            for e in filter_committed_essays(_select_essay_metrics(chunk)):
                all_essay_rows[str(e["id"])] = e

        fb_by_essay: dict[str, tuple[int, float]] = {}
        for chunk in _chunks(all_owned_ids):
            for f in fetch_all(
                lambda c=chunk: (
                    # GV-1a SPEND-analytics exception: read BASE table (ALL versions).
                    supabase_admin.table("writing_feedback")
                    .select("essay_id, tokens_input, tokens_output, cost_usd")
                    .in_("essay_id", c)
                    .order("essay_id")
                    .order("id")
                )
            ):
                eid = str(f.get("essay_id") or "")
                if not eid:
                    continue
                prev_tok, prev_cost = fb_by_essay.get(eid, (0, 0.0))
                tok = (f.get("tokens_input") or 0) + (f.get("tokens_output") or 0)
                cost = float(f.get("cost_usd") or 0)
                fb_by_essay[eid] = (prev_tok + tok, prev_cost + cost)

        out = []
        for ins in instructors:
            x = str(ins["id"])
            eids = owned_by_inst.get(x, set())
            essays = [all_essay_rows[eid] for eid in eids if eid in all_essay_rows]
            n_graded = sum(1 for e in essays if e.get("status") == "delivered")
            n_regraded = sum(1 for e in essays if (e.get("regrade_count") or 0) > 0)
            regrade_events = sum((e.get("regrade_count") or 0) for e in essays)
            tokens = sum(fb_by_essay.get(eid, (0, 0.0))[0] for eid in eids)
            cost = sum(fb_by_essay.get(eid, (0, 0.0))[1] for eid in eids)

            out.append({
                "instructor_id":  ins["id"],
                "email":          ins.get("email"),
                "display_name":   ins.get("display_name"),
                "students":       student_count.get(x, 0),
                "prompts":        prompt_count.get(x, 0),
                "graded":         n_graded,
                "regraded":       n_regraded,
                "regrade_events": regrade_events,
                "tokens":         tokens,
                "cost_usd":       round(cost, 4),
            })
        return out

    return await asyncio.to_thread(_load)
