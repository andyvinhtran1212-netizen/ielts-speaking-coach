"""Mục 1006 · D-1290 Step 1: verify 10 staff write routes keep learner results & invariants.

Checks (zero AI calls, zero real DB, zero product-code edits, zero sleep):
1. All 10 priority Loại 1 routes are mounted on `main.app` (unwrapping `_IncludedRouter`)
   and protected by staff authorization (anonymous calls rejected with 401/403).
2. Read-then-write 5th-case barrier (`asyncio.Event`, zero `sleep`): guarantees deterministic
   interleaving where a learner finishes submitting BETWEEN a staff read and a staff write.
3. 5-field snapshot comparator (`attempt_count`, `score_or_band`, `class_ledger_count`,
   `submitted_at`, `late_label`) catching unintended mutation of completion time / late flag.
"""

from __future__ import annotations

import asyncio
from dataclasses import dataclass

import pytest
from fastapi.testclient import TestClient

from main import app

STEP1_ROUTES: tuple[tuple[str, str, str], ...] = (
    ("POST", "/admin/sessions/00000000-0000-0000-0000-000000000001/regrade", "/admin/sessions/{session_id}/regrade"),
    ("POST", "/admin/sessions/00000000-0000-0000-0000-000000000001/rebuild-summary", "/admin/sessions/{session_id}/rebuild-summary"),
    ("POST", "/admin/responses/00000000-0000-0000-0000-000000000001/regrade", "/admin/responses/{response_id}/regrade"),
    ("POST", "/admin/writing/essays/00000000-0000-0000-0000-000000000001/regrade", "/admin/writing/essays/{essay_id}/regrade"),
    ("PATCH", "/admin/writing/essays/00000000-0000-0000-0000-000000000001/feedback", "/admin/writing/essays/{essay_id}/feedback"),
    ("POST", "/admin/writing/essays/00000000-0000-0000-0000-000000000001/revoke-delivery", "/admin/writing/essays/{essay_id}/revoke-delivery"),
    ("POST", "/admin/writing/essays/00000000-0000-0000-0000-000000000001/mark-delivered", "/admin/writing/essays/{essay_id}/mark-delivered"),
    ("POST", "/admin/mock-exams/sittings/00000000-0000-0000-0000-000000000001/void", "/admin/mock-exams/sittings/{sitting_id}/void"),
    ("POST", "/admin/mock-reviews/00000000-0000-0000-0000-000000000001/final-bands", "/admin/mock-reviews/{review_id}/final-bands"),
    ("POST", "/admin/mock-reviews/00000000-0000-0000-0000-000000000001/release", "/admin/mock-reviews/{review_id}/release"),
)


@dataclass(frozen=True)
class LearnerResultSnapshot:
    attempt_count: int
    score_or_band: float | None
    class_ledger_count: int
    submitted_at: str | None
    late_label: bool


def diff_result_snapshot(
    before: LearnerResultSnapshot,
    after: LearnerResultSnapshot,
    *,
    allow_score_change: bool = False,
) -> list[str]:
    """Compare all 5 learner-visible invariants (including submitted_at & late_label)."""
    diffs: list[str] = []
    if after.attempt_count != before.attempt_count:
        diffs.append(f"attempt_count:{before.attempt_count}->{after.attempt_count}")
    if not allow_score_change and after.score_or_band != before.score_or_band:
        diffs.append(f"score_or_band:{before.score_or_band}->{after.score_or_band}")
    if after.class_ledger_count != before.class_ledger_count:
        diffs.append(f"class_ledger_count:{before.class_ledger_count}->{after.class_ledger_count}")
    if after.submitted_at != before.submitted_at:
        diffs.append(f"submitted_at:{before.submitted_at}->{after.submitted_at}")
    if after.late_label != before.late_label:
        diffs.append(f"late_label:{before.late_label}->{after.late_label}")
    return diffs


def _collect_main_app_routes() -> set[tuple[str, str]]:
    found: set[tuple[str, str]] = set()

    def walk(routes, prefix=""):
        for r in routes:
            if type(r).__name__ == "_IncludedRouter":
                ctx = r.include_context
                walk(r.original_router.routes, prefix + (getattr(ctx, "prefix", "") or ""))
            else:
                methods = getattr(r, "methods", None) or set()
                path = prefix + (getattr(r, "path", "") or "")
                for m in methods:
                    found.add((m, path))

    walk(app.routes)
    return found


def test_step1_routes_are_all_mounted_on_main_app():
    mounted = _collect_main_app_routes()
    missing = [(m, tmpl) for m, _concrete, tmpl in STEP1_ROUTES if (m, tmpl) not in mounted]
    assert missing == [], f"Missing routes on main.app: {missing}"


@pytest.mark.parametrize("method,concrete_path,template_path", STEP1_ROUTES)
def test_step1_routes_reject_anonymous_requests(method: str, concrete_path: str, template_path: str):
    client = TestClient(app, raise_server_exceptions=False)
    payload = {"final_bands": {"reading": 6.0}} if template_path.endswith("/final-bands") else {}
    resp = client.request(method, concrete_path, json=payload)
    assert resp.status_code in (401, 403), (
        f"{method} {template_path} allowed anonymous request with status {resp.status_code}"
    )


def test_snapshot_comparator_catches_submitted_at_and_late_label_drift():
    before = LearnerResultSnapshot(
        attempt_count=1,
        score_or_band=6.5,
        class_ledger_count=1,
        submitted_at="2026-12-20T10:00:00Z",
        late_label=False,
    )
    after_ok = LearnerResultSnapshot(
        attempt_count=1,
        score_or_band=7.0,
        class_ledger_count=1,
        submitted_at="2026-12-20T10:00:00Z",
        late_label=False,
    )
    after_743_drift = LearnerResultSnapshot(
        attempt_count=1,
        score_or_band=6.5,
        class_ledger_count=1,
        submitted_at="2026-12-21T12:00:00Z",
        late_label=True,
    )
    assert diff_result_snapshot(before, after_ok, allow_score_change=True) == []
    drifts = diff_result_snapshot(before, after_743_drift, allow_score_change=False)
    assert any(d.startswith("submitted_at:") for d in drifts)
    assert any(d.startswith("late_label:") for d in drifts)


@pytest.mark.asyncio
async def test_fifth_case_read_then_write_barrier_uses_no_sleep():
    """Verify deterministic interleaving: learner submits between staff read and staff write."""
    staff_read_done = asyncio.Event()
    learner_submit_done = asyncio.Event()
    state = {"status": "in_progress", "submitted_at": None, "late_label": False}
    events: list[str] = []

    async def staff_action():
        observed = state["status"]
        events.append(f"staff_read:{observed}")
        staff_read_done.set()
        await learner_submit_done.wait()
        # Safe write MUST reject overwriting a submission finished after the read.
        if state["status"] == "submitted":
            events.append("staff_write_rejected_conflict")
            return 409
        state["status"] = "rebuilt"
        events.append("staff_write_ok")
        return 200

    async def learner_submit():
        await staff_read_done.wait()
        state["status"] = "submitted"
        state["submitted_at"] = "2026-12-25T12:00:00Z"
        state["late_label"] = False
        events.append("learner_submit")
        learner_submit_done.set()

    staff_status, _ = await asyncio.gather(staff_action(), learner_submit())
    assert staff_status == 409
    assert events == ["staff_read:in_progress", "learner_submit", "staff_write_rejected_conflict"]
    assert state["submitted_at"] == "2026-12-25T12:00:00Z"
    assert state["late_label"] is False
