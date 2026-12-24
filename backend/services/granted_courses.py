"""services/granted_courses.py — the class and re-practice courses a learner was
granted (LEARNERCORE-0063 FR-032, FR-102; D-681).

`/course` and `/course/assigned` list these courses with ONE rule, kept here:
the grant is active, has started and carries a course code; one row per course.
A grant that starts later is left out because the lessons route would answer
403 for it (`entitlements.has_course_access`). A closed or archived product
stays: access depends on the grant, not on the product's sale state.
"""

from __future__ import annotations

from datetime import datetime
from typing import Any, Dict, Iterable, List

CLASS_GRANT_KINDS = ("class", "repractice")


def granted_courses(rows: Iterable[Any], now: datetime,
                    kinds: Iterable[str] = CLASS_GRANT_KINDS) -> List[Dict[str, str]]:
    """`[{"course_code", "title"}]` from rows shaped like `GET /api/me/courses`
    items. The kind filter runs before the de-duplication, so a class grant of
    the same course never hides a re-practice one."""
    from services.entitlements import parse_ts

    wanted = set(kinds)
    out: Dict[str, Dict[str, str]] = {}
    for row in rows:
        if not isinstance(row, dict) or row.get("kind") not in wanted or row.get("state") != "active":
            continue
        code = str(row.get("course_code") or "").strip()
        starts = parse_ts(row.get("starts_at"))
        if not code or code in out or (starts is not None and starts > now):
            continue
        out[code] = {"course_code": code, "title": row.get("title") or code}
    return list(out.values())


def read_repractice_courses(user_id: str, now: datetime) -> List[Dict[str, str]]:
    """The learner's re-practice courses, from the grants and course names only
    (no credits, orders or retention, whose failure must not hide a course).
    Raises when a read fails: the caller reports it, never "no courses"."""
    from routers.me_access import fetch_courses
    from services import entitlements as ent

    grants = ent.fetch_entitlement_rows(str(user_id))
    if not grants:
        return []
    items = ent.build_access(grants, ent.fetch_products(g.get("product_id") for g in grants), [], [], now)
    items = [item for item in items if item.kind == "repractice" and item.status == "active"]
    courses = fetch_courses(item.course_id for item in items)
    rows = []
    for item in items:
        course = courses.get(item.course_id or "") or {}
        rows.append({
            "course_code": course.get("code"),
            "title": (item.product or {}).get("title") or course.get("name"),
            "kind": item.kind,
            "state": item.status,
            "starts_at": item.starts_at,
        })
    return granted_courses(rows, now, kinds=("repractice",))
