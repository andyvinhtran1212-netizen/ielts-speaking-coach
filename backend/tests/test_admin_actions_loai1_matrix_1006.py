"""Mục 1006 · D-1290: full 57-route Loại 1 matrix mount & auth-guard verification.

Zero AI calls, zero real DB, zero product-code edits, zero skip/xfail.
"""

from __future__ import annotations

import re

import pytest
from fastapi.testclient import TestClient

from main import app

DUMMY_ID = "00000000-0000-0000-0000-000000000001"

LOAI_1_ROUTES: tuple[tuple[str, str], ...] = (
    ("POST", "/admin/cohorts/{cohort_id}/assignments"),
    ("PATCH", "/admin/cohorts/{cohort_id}/assignments/{assignment_id}"),
    ("POST", "/admin/cohorts/{cohort_id}/assignments/{assignment_id}/backfill"),
    ("PATCH", "/admin/cohorts/{cohort_id}/assignments/{assignment_id}/due"),
    ("POST", "/admin/cohorts/{cohort_id}/assignments/{assignment_id}/return/{student_id}"),
    ("POST", "/admin/cohorts/{cohort_id}/listening-source-assignments"),
    ("POST", "/admin/instructor/reviews/{review_id}/claim"),
    ("POST", "/admin/instructor/reviews/{review_id}/release"),
    ("POST", "/admin/mock-exams/sittings/{sitting_id}/record-speaking"),
    ("POST", "/admin/mock-exams/sittings/{sitting_id}/void"),
    ("POST", "/admin/mock-exams/{exam_id}/bulk-claim"),
    ("POST", "/admin/mock-exams/{exam_id}/bulk-final-bands"),
    ("POST", "/admin/mock-exams/{exam_id}/bulk-release"),
    ("POST", "/admin/mock-exams/{exam_id}/collect"),
    ("POST", "/admin/mock-exams/{exam_id}/writing/bulk-grade"),
    ("POST", "/admin/mock-reviews/{review_id}/claim"),
    ("POST", "/admin/mock-reviews/{review_id}/final-bands"),
    ("POST", "/admin/mock-reviews/{review_id}/release"),
    ("POST", "/admin/mock-reviews/{review_id}/release-claim"),
    ("POST", "/admin/mock-reviews/{review_id}/speaking-assessment"),
    ("POST", "/admin/writing/essays/bulk-mark-delivered"),
    ("POST", "/admin/writing/essays/{essay_id}/grade-rating"),
    ("POST", "/admin/writing/essays/{essay_id}/mark-delivered"),
    ("POST", "/admin/writing/assignments"),
    ("POST", "/admin/writing/assignments/fan-out"),
    ("PATCH", "/admin/writing/assignments/{assignment_id}"),
    ("POST", "/instructor/assignments"),
    ("POST", "/instructor/assignments/duplicates-preview"),
    ("POST", "/instructor/assignments/fan-out"),
    ("DELETE", "/instructor/assignments/{assignment_id}"),
    ("PATCH", "/instructor/assignments/{assignment_id}"),
    ("POST", "/instructor/codes"),
    ("POST", "/instructor/cohorts"),
    ("PATCH", "/instructor/essays/{essay_id}/feedback"),
    ("PATCH", "/instructor/essays/{essay_id}/instructor-note"),
    ("POST", "/instructor/prompts"),
    ("DELETE", "/instructor/prompts/{prompt_id}"),
    ("PATCH", "/instructor/prompts/{prompt_id}"),
    ("POST", "/instructor/reviews/{review_id}/claim"),
    ("POST", "/instructor/reviews/{review_id}/release"),
    ("PATCH", "/admin/mock-corrections/class-assignments/{assignment_id}"),
    ("POST", "/admin/mock-corrections/content-versions/{content_version}/approve"),
    ("PATCH", "/admin/mock-corrections/mock-exams/{exam_id}"),
    ("PATCH", "/admin/mock-corrections/public-tests/{skill}/{test_id}"),
    ("POST", "/admin/responses/{response_id}/regrade"),
    ("POST", "/admin/sessions/{session_id}/rebuild-summary"),
    ("POST", "/admin/sessions/{session_id}/regrade"),
    ("POST", "/admin/instructor/reviews/{review_id}/deliver"),
    ("PATCH", "/admin/writing/essays/{essay_id}/feedback"),
    ("POST", "/admin/writing/essays/{essay_id}/regrade"),
    ("POST", "/admin/writing/essays/{essay_id}/revoke-delivery"),
    ("POST", "/admin/writing/essays/{essay_id}/start-grading"),
    ("PATCH", "/admin/writing/regrade-requests/{request_id}"),
    ("POST", "/instructor/essays/{essay_id}/compose"),
    ("POST", "/instructor/essays/{essay_id}/regrade"),
    ("POST", "/instructor/essays/{essay_id}/revoke-delivery"),
    ("POST", "/instructor/reviews/{review_id}/deliver"),
)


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


def _concrete(path: str) -> str:
    return re.sub(r"\{[^}]+\}", DUMMY_ID, path)


def test_all_57_loai1_routes_are_mounted_on_main_app():
    mounted = _collect_main_app_routes()
    missing = [(m, p) for m, p in LOAI_1_ROUTES if (m, p) not in mounted]
    assert missing == [], f"Missing Loại 1 routes on main.app: {missing}"
    assert len(LOAI_1_ROUTES) == 57


@pytest.mark.parametrize("method,template_path", LOAI_1_ROUTES)
def test_loai1_route_never_allows_anonymous_write(method: str, template_path: str):
    client = TestClient(app, raise_server_exceptions=False)
    resp = client.request(method, _concrete(template_path), json={})
    # Reject with 401/403 (or 422 when Pydantic validates body before auth dep).
    assert resp.status_code in (401, 403, 422), (
        f"{method} {template_path} returned unexpected status {resp.status_code} for anonymous caller"
    )
