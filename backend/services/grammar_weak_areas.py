"""The learner's weak grammar areas: one rule for the learner's grammar
dashboard (``GET /grammar/dashboard-data`` ``weak_areas``) and the admin
learner profile's Học tập tab (``weak_grammar_groups``, ADMINIA-0074 FR-025).

A grammar article recommended to the learner at least twice in the last 30
days (``grammar_recommendations``, written per Speaking response by
``grading.py``) enters the weak list; subsequent correct direct grammar practice
(``quiz``, ``microcheck``, ``exam_right`` in ``kp_evidence``) deducts or clears
the weakness chronologically, while subsequent wrong practice adds practice
debt that must be overcome first. The five strongest remaining weaknesses are
shown. Rows whose article is no longer in the content index are dropped, never
deleted.
"""

from __future__ import annotations

import math
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Optional

from services import kp_evidence
from services.supabase_paging import fetch_all

WINDOW_DAYS = 30
MIN_OCCURRENCES = 2
TOP = 5

_MIN_TS = datetime.min.replace(tzinfo=timezone.utc)


def _event_sort_key(ts_value: Any, kind_rank: int) -> tuple[datetime, str, int]:
    parsed = kp_evidence._parse_ts(ts_value)
    return (parsed if parsed is not None else _MIN_TS, str(ts_value or ""), kind_rank)


def weak_areas(
    rows: list[dict],
    get_article: Callable[[Any], Optional[dict]],
    *,
    practice_events: Optional[list[dict]] = None,
) -> list[dict]:
    """``rows``: the learner's ``grammar_recommendations`` of the window
    (``recommended_slug``, ``created_at``).

    ``practice_events``: optional direct grammar practice ``kp_evidence`` rows
    within the window (``ref_slug``, ``source``, ``signal``, ``weight``,
    ``created_at``). Correct practice after errors deducts/clears the weakness.
    """
    eligible_rows = [r for r in rows if get_article(r.get("recommended_slug"))]
    events_by_slug: dict[str, list[tuple[tuple[datetime, str, int], str, dict]]] = defaultdict(list)
    first_seen_order: dict[str, int] = {}
    last_seen: dict[str, str] = {}

    for idx, r in enumerate(eligible_rows):
        slug = r.get("recommended_slug")
        if not slug:
            continue
        if slug not in first_seen_order:
            first_seen_order[slug] = idx
        created_at = r.get("created_at")
        if slug not in last_seen or str(created_at or "") > str(last_seen[slug] or ""):
            last_seen[slug] = created_at
        events_by_slug[slug].append((_event_sort_key(created_at, 0), "rec", r))

    for ev in practice_events or []:
        slug = ev.get("ref_slug")
        source = ev.get("source")
        if not slug or slug not in events_by_slug or source not in kp_evidence.GRAMMAR_CLEARANCE_SOURCES:
            continue
        events_by_slug[slug].append((_event_sort_key(ev.get("created_at"), 1), "practice", ev))

    remaining_by_slug: dict[str, int] = {}
    for slug, events in events_by_slug.items():
        events.sort(key=lambda item: item[0])
        open_penalty = 0.0
        practice_debt = 0.0
        for _key, kind, row in events:
            if kind == "rec":
                open_penalty += 1.0
                continue
            try:
                signal = int(row.get("signal") or 0)
            except (TypeError, ValueError):
                continue
            raw_weight = row.get("weight")
            try:
                weight = float(raw_weight) if raw_weight is not None else kp_evidence.WEIGHTS.get(row.get("source", ""), 1.0)
            except (TypeError, ValueError):
                weight = kp_evidence.WEIGHTS.get(row.get("source", ""), 1.0)
            if not math.isfinite(weight) or weight <= 0:
                continue
            if signal < 0:
                if open_penalty > 0:
                    practice_debt += weight
            elif signal > 0:
                paid = min(practice_debt, weight)
                practice_debt -= paid
                leftover = weight - paid
                if leftover > 0:
                    open_penalty = max(0.0, open_penalty - leftover)
                if open_penalty <= 1e-9:
                    open_penalty = 0.0
                    practice_debt = 0.0
        count = int(math.ceil(open_penalty - 1e-9)) if open_penalty > 1e-9 else 0
        if count >= MIN_OCCURRENCES:
            remaining_by_slug[slug] = count

    ranked_slugs = sorted(
        remaining_by_slug,
        key=lambda slug: (-remaining_by_slug[slug], first_seen_order[slug]),
    )[:TOP]

    return [
        {
            "tag": slug,
            "label_vi": (get_article(slug) or {}).get("title", slug),
            "category": (get_article(slug) or {}).get("category", ""),
            "occurrence_count": remaining_by_slug[slug],
            "last_seen_at": last_seen.get(slug),
        }
        for slug in ranked_slugs
    ]


def load_weak_areas_for_user_with_status(
    db: Any,
    user_id: str,
    *,
    now: Optional[datetime] = None,
    eligible_slugs: Optional[list[str]] = None,
    fetch_rows: Optional[Callable[[str], list[dict]]] = None,
    get_article: Optional[Callable[[Any], Optional[dict]]] = None,
    practice_db: Any = None,
) -> tuple[list[dict], list[dict], bool]:
    """Load weak grammar areas plus ``practice_events_unavailable`` flag (mục 849 F-3)."""
    if get_article is None:
        from services.grammar_content import grammar_service
        get_article = grammar_service.get_article_by_slug
    ref_now = now or datetime.now(timezone.utc)
    since = (ref_now - timedelta(days=WINDOW_DAYS)).isoformat()

    if fetch_rows is not None:
        raw_rows = fetch_rows(since) or []
    else:
        def _build_recs_query():
            q = (
                db.table("grammar_recommendations")
                .select("id, recommended_slug, session_id, response_id, created_at")
                .eq("user_id", user_id)
                .gte("created_at", since)
                .order("created_at")
                .order("id")
            )
            if eligible_slugs:
                q = q.in_("recommended_slug", eligible_slugs)
            return q

        raw_rows = fetch_all(_build_recs_query, label="grammar_weak_areas")

    filtered_rows = [r for r in raw_rows if get_article(r.get("recommended_slug"))]
    if not filtered_rows:
        return [], [], False
    practice_events_unavailable = False
    try:
        practice_events = kp_evidence.get_recent_grammar_practice_events(user_id, since, db=practice_db)
    except kp_evidence.KPEvidenceReadError:
        practice_events = []
        practice_events_unavailable = True
    areas = weak_areas(filtered_rows, get_article, practice_events=practice_events)
    return areas, filtered_rows, practice_events_unavailable


def load_weak_areas_for_user(
    db: Any,
    user_id: str,
    *,
    now: Optional[datetime] = None,
    eligible_slugs: Optional[list[str]] = None,
    fetch_rows: Optional[Callable[[str], list[dict]]] = None,
    get_article: Optional[Callable[[Any], Optional[dict]]] = None,
    practice_db: Any = None,
) -> tuple[list[dict], list[dict]]:
    """Shared 30-day grammar weakness loader across learner /home, /grammar, and admin profile."""
    areas, filtered_rows, _unavailable = load_weak_areas_for_user_with_status(
        db,
        user_id,
        now=now,
        eligible_slugs=eligible_slugs,
        fetch_rows=fetch_rows,
        get_article=get_article,
        practice_db=practice_db,
    )
    return areas, filtered_rows


def recent_session_ratio(
    rec_rows: list[dict],
    slug: str,
    occurrence_count: int,
    completed_session_ids: set[str] | list[str] | tuple[str, ...],
) -> tuple[int, int]:
    """Compute `(error_sessions, total_recent_sessions)` for a weak grammar slug
    over the 30-day window, matching Today (`repeat_error`) and Class repeat errors."""
    remaining = max(0, int(occurrence_count))
    slug_recs = sorted(
        (r for r in rec_rows if r.get("recommended_slug") == slug and r.get("session_id")),
        key=lambda r: str(r.get("created_at") or ""),
    )
    active_recs = slug_recs[-remaining:] if remaining else []
    error_sess_ids = {r["session_id"] for r in active_recs}
    eligible_sess_ids = {r.get("session_id") for r in rec_rows if r.get("session_id")}
    eligible_sess_ids.update(sid for sid in completed_session_ids if sid)
    return len(error_sess_ids), len(eligible_sess_ids)
