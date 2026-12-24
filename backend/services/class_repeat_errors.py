"""K-G12-A2: Lỗi cả lớp đang lặp lại (admin class page block).

Reads the class's active roster via ``active_students_for_cohort`` and rolls up
each activated learner's 30-day grammar weaknesses using the single canonical
``grammar_weak_areas`` rule (Speaking recommendations >= 2 in 30 days, reduced
chronologically by direct quiz/microcheck/exam practice in ``kp_evidence``).

Zero migrations, zero AI calls, batched queries across the roster (no N+1).
"""

from __future__ import annotations

import logging
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Iterable, Optional
from urllib.parse import quote

from services import admin_learner_directory, grammar_weak_areas, kp_evidence
from services.class_membership_service import active_students_for_cohort

logger = logging.getLogger(__name__)

MAX_CLASS_REPEAT_ERRORS = 3
_CHUNK = 100
_PAGE = 1000


def _paged(query_factory: Callable[[], Any]) -> list[dict]:
    rows: list[dict] = []
    start = 0
    while True:
        page = query_factory().range(start, start + _PAGE - 1).execute().data or []
        rows.extend(page)
        if len(page) < _PAGE:
            return rows
        start += _PAGE


def _student_sort_key(item: dict[str, Any]) -> tuple[str, str, str]:
    folded = admin_learner_directory.fold(item.get("name"))
    return (folded.split()[-1] if folded else "", folded, str(item.get("ref") or ""))


def _batched_recommendations(
    db: Any,
    user_ids: list[str],
    since_iso: str,
    get_article: Callable[[Any], Optional[dict]],
) -> dict[str, list[dict]]:
    grouped: dict[str, list[dict]] = defaultdict(list)
    for start in range(0, len(user_ids), _CHUNK):
        chunk = user_ids[start:start + _CHUNK]
        rows = _paged(
            lambda c=chunk: (
                db.table("grammar_recommendations")
                .select("user_id, recommended_slug, session_id, response_id, created_at")
                .in_("user_id", c)
                .gte("created_at", since_iso)
                .order("created_at")
                .order("id")
            )
        )
        for row in rows:
            uid = row.get("user_id")
            if not uid or not get_article(row.get("recommended_slug")):
                continue
            grouped[str(uid)].append(row)
    return grouped


def _batched_completed_sessions(db: Any, user_ids: list[str], since_iso: str) -> dict[str, set[str]]:
    sessions_by_user: dict[str, set[str]] = defaultdict(set)
    try:
        for start in range(0, len(user_ids), _CHUNK):
            chunk = user_ids[start:start + _CHUNK]
            rows = _paged(
                lambda c=chunk: (
                    db.table("sessions")
                    .select("id, user_id")
                    .in_("user_id", c)
                    .eq("status", "completed")
                    .gte("completed_at", since_iso)
                    .order("id")
                )
            )
            for row in rows:
                uid = row.get("user_id")
                sid = row.get("id")
                if uid and sid:
                    sessions_by_user[str(uid)].add(str(sid))
    except Exception as exc:  # noqa: BLE001 — fall back to recommendation session count
        logger.warning("[class-repeat-errors] completed sessions lookup failed: %s", exc)
    return sessions_by_user


def build_class_repeat_errors(
    db: Any,
    cohort_id: str,
    *,
    now: Optional[datetime] = None,
    get_article: Optional[Callable[[Any], Optional[dict]]] = None,
) -> dict[str, Any]:
    """Return top 3 recurring grammar weaknesses across active learners in ``cohort_id``."""
    if get_article is None:
        from services.grammar_content import grammar_service
        get_article = grammar_service.get_article_by_slug

    roster = active_students_for_cohort(db, cohort_id, "id, student_code, full_name, user_id, archived_at")
    learners_by_user: dict[str, dict[str, str]] = {}
    for row in roster:
        if row.get("archived_at") is not None:
            continue
        uid = str(row.get("user_id") or "").strip()
        sid = str(row.get("id") or "").strip()
        if not uid or not sid or uid in learners_by_user:
            continue
        learners_by_user[uid] = {
            "ref": f"u-{uid}",
            "student_id": sid,
            "name": str(row.get("full_name") or "").strip() or "Học viên",
        }

    if not learners_by_user:
        return {"cohort_id": cohort_id, "window_days": grammar_weak_areas.WINDOW_DAYS, "items": []}

    ref_now = now or datetime.now(timezone.utc)
    since_iso = (ref_now - timedelta(days=grammar_weak_areas.WINDOW_DAYS)).isoformat()

    recs_by_user = _batched_recommendations(db, list(learners_by_user), since_iso, get_article)
    if not recs_by_user:
        return {"cohort_id": cohort_id, "window_days": grammar_weak_areas.WINDOW_DAYS, "items": []}

    practice_events_unavailable = False
    try:
        practice_by_user = kp_evidence.get_recent_grammar_practice_events_for_users(
            list(recs_by_user), since_iso, db=db,
        )
    except kp_evidence.KPEvidenceReadError:
        practice_by_user = {}
        practice_events_unavailable = True

    areas_by_user: dict[str, list[dict]] = {}
    for uid, rec_rows in recs_by_user.items():
        areas = grammar_weak_areas.weak_areas(
            rec_rows, get_article, practice_events=practice_by_user.get(uid, []),
        )
        if areas:
            areas_by_user[uid] = areas

    if not areas_by_user:
        return {"cohort_id": cohort_id, "window_days": grammar_weak_areas.WINDOW_DAYS, "items": []}

    completed_by_user = _batched_completed_sessions(db, list(areas_by_user), since_iso)

    by_slug: dict[str, dict[str, Any]] = {}
    for uid, areas in areas_by_user.items():
        person = learners_by_user[uid]
        rec_rows = recs_by_user[uid]
        completed = completed_by_user.get(uid, set())
        for area in areas:
            slug = str(area.get("tag") or "").strip()
            if not slug:
                continue
            article = get_article(slug) or {}
            title = str(article.get("title") or area.get("label_vi") or slug)
            category = str(article.get("category") or area.get("category") or "").strip()
            occurrence_count = max(1, int(area.get("occurrence_count") or 0))
            count, of = grammar_weak_areas.recent_session_ratio(
                rec_rows, slug, occurrence_count, completed,
            )
            if count <= 0:
                count = occurrence_count
                of = max(count, len(completed))
            bucket = by_slug.get(slug)
            if bucket is None:
                bucket = {
                    "slug": slug,
                    "title": title,
                    "category": category,
                    "grammar_href": (
                        f"/grammar/{quote(category, safe='')}/{quote(slug, safe='')}"
                        if category and slug else None
                    ),
                    "students": [],
                    "_total_occurrences": 0,
                }
                by_slug[slug] = bucket
            bucket["students"].append({
                "ref": person["ref"],
                "student_id": person["student_id"],
                "name": person["name"],
                "count": count,
                "of": of,
            })
            bucket["_total_occurrences"] += occurrence_count

    ranked = sorted(
        by_slug.values(),
        key=lambda item: (
            -len(item["students"]),
            -item["_total_occurrences"],
            admin_learner_directory.fold(item["title"]),
            item["slug"],
        ),
    )[:MAX_CLASS_REPEAT_ERRORS]

    items: list[dict[str, Any]] = []
    for item in ranked:
        students = sorted(item["students"], key=_student_sort_key)
        items.append({
            "slug": item["slug"],
            "title": item["title"],
            "category": item["category"],
            "grammar_href": item["grammar_href"],
            "student_count": len(students),
            "students": students,
        })

    return {
        "cohort_id": cohort_id,
        "window_days": grammar_weak_areas.WINDOW_DAYS,
        "practice_events_unavailable": practice_events_unavailable,
        "items": items,
    }


def build_scoped_repeat_errors(
    db: Any,
    cohort_ids: Optional[Iterable[str]],
    *,
    now: Optional[datetime] = None,
    get_article: Optional[Callable[[Any], Optional[dict]]] = None,
) -> dict[str, Any]:
    """Return recurring class grammar errors for every accessible cohort in scope."""
    if cohort_ids is not None:
        ids = sorted({str(cid) for cid in cohort_ids if cid})
        if not ids:
            return {"classes": []}
        cohorts: list[dict[str, Any]] = []
        for start in range(0, len(ids), _CHUNK):
            chunk = ids[start:start + _CHUNK]
            rows = (
                db.table("cohorts")
                .select("id, name, is_active, archived_at")
                .in_("id", chunk)
                .is_("archived_at", "null")
                .execute()
                .data or []
            )
            cohorts.extend(rows)
    else:
        cohorts = (
            db.table("cohorts")
            .select("id, name, is_active, archived_at")
            .eq("is_active", True)
            .is_("archived_at", "null")
            .execute()
            .data or []
        )

    active_cohorts = [
        row for row in cohorts
        if row.get("id") and row.get("archived_at") is None and row.get("is_active", True) is not False
    ]
    active_cohorts.sort(
        key=lambda row: (admin_learner_directory.fold(row.get("name")), str(row.get("id") or "")),
    )

    classes: list[dict[str, Any]] = []
    for cohort in active_cohorts:
        cid = str(cohort["id"])
        summary = build_class_repeat_errors(db, cid, now=now, get_article=get_article)
        if not summary.get("items"):
            continue
        classes.append({
            "cohort_id": cid,
            "cohort_name": str(cohort.get("name") or "").strip() or "Lớp",
            "window_days": summary["window_days"],
            "items": summary["items"],
        })
    return {"classes": classes}
