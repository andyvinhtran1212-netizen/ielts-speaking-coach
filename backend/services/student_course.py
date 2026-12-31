"""services/student_course.py — the Lộ trình page payload (LEARNERCORE-0063 T15,
amendment 1, FR-030…FR-037).

    GET /api/student/course -> get_course_concurrent(...)

Read-only (FR-085). `assigned_open` reuses Today’s counting rules and
reflects the requesting learner’s accepted hand-ins without updating the ledger.
Private reads are scoped to the caller. The service-role reads run with one
worker thread per part. A part that raises lands in `degraded` and keeps its
empty default. Online access and the public catalogue reuse G04. Lesson
progress reuses COURSELESSON-0064's published-lesson and progress readers;
a missing table or failed progress read hides progress without hiding the course.
"""

from __future__ import annotations

import asyncio
import contextvars
import logging
from datetime import datetime, timezone
from time import perf_counter
from typing import Any, Callable, Dict, List, Optional, Tuple

from services import student_today
from services.granted_courses import granted_courses

logger = logging.getLogger(__name__)

_DEGRADABLE = ("online", "other_products", "class", "assigned_open")


# ── join points for other packages ───────────────────────────────────────────


def _courses_for(user_id: str, now: datetime) -> Dict[str, Any]:
    """Reuse the authenticated learner’s G04 course reads and response builder."""
    from routers.me_access import _my_courses_reads, build_my_courses

    items, balance, courses, orders, window = _my_courses_reads(user_id)
    return build_my_courses(items, balance, courses, orders, now, window)


def _catalog_for() -> List[Dict[str, Any]]:
    """Use the same public, unarchived online products as G04’s catalogue."""
    from routers.courses_public import fetch_catalog_products

    return fetch_catalog_products()


def _summarize_course_progress(
    published_ids: List[str],
    progress_by_lesson: Dict[str, Dict[str, Any]],
) -> Optional[Dict[str, Any]]:
    if not published_ids:
        return None
    done = 0
    last_dt: Optional[datetime] = None
    for lid in published_ids:
        row = progress_by_lesson.get(lid) or {}
        if row.get("completed_at"):
            done += 1
        for field in ("opened_at", "completed_at"):
            ts = student_today._parse_ts(row.get(field))
            if ts is not None and (last_dt is None or ts > last_dt):
                last_dt = ts
    return {
        "done": done,
        "total": len(published_ids),
        "last_at": last_dt.isoformat() if last_dt is not None else None,
    }


def _default_lesson_progress_for(user_id: str, course_code: str) -> Optional[Dict[str, Any]]:
    """COURSELESSON-0064: {"done", "total", "last_at"} for one course."""
    if not user_id or not course_code:
        return None
    return _lesson_progress_batch(user_id, [str(course_code)]).get(str(course_code))


_lesson_progress_for = _default_lesson_progress_for


def _lesson_progress_batch(
    user_id: str,
    course_codes: List[str],
) -> Dict[str, Optional[Dict[str, Any]]]:
    """COURSELESSON-0064: batched {"done", "total", "last_at"} across unique courses (<= 3 DB reads)."""
    unique_codes = list(dict.fromkeys(str(c) for c in course_codes if c))
    if not user_id or not unique_codes:
        return {}
    from services import course_outline

    try:
        crows = (
            course_outline.supabase_admin.table("courses")
            .select("id, code")
            .in_("code", unique_codes)
            .execute()
            .data
        ) or []
        code_by_id: Dict[str, str] = {}
        for row in crows:
            cid = row.get("id")
            code = row.get("code")
            if cid and code and str(cid) not in code_by_id:
                code_by_id[str(cid)] = str(code)
        course_ids = list(code_by_id.keys())
        if not course_ids:
            return {}

        page = getattr(course_outline, "_PAGE", 1000)
        lessons: List[Dict[str, Any]] = []
        start = 0
        while True:
            batch = list(
                (
                    course_outline.supabase_admin.table("course_lessons")
                    .select("id, course_id")
                    .in_("course_id", course_ids)
                    .eq("is_published", True)
                    .order("id")
                    .range(start, start + page - 1)
                    .execute()
                    .data
                )
                or []
            )
            lessons.extend(batch)
            if len(batch) < page:
                break
            start += page

        published_by_code: Dict[str, List[str]] = {}
        all_published_ids: List[str] = []
        for row in lessons:
            lid = row.get("id")
            cid = row.get("course_id")
            if not lid or not cid:
                continue
            code = code_by_id.get(str(cid))
            if not code:
                continue
            lid_s = str(lid)
            published_by_code.setdefault(code, []).append(lid_s)
            all_published_ids.append(lid_s)
        if not all_published_ids:
            return {}

        progress_by_lesson = course_outline.fetch_progress(str(user_id), all_published_ids)
    except Exception as exc:  # noqa: BLE001
        if course_outline.is_lessons_table_missing(exc):
            return {}
        raise

    return {
        code: _summarize_course_progress(lids, progress_by_lesson)
        for code, lids in published_by_code.items()
    }


# ── online group (FR-031, FR-037) ─────────────────────────────────────────────


def _int_or_none(value: Any) -> Optional[int]:
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    return None


def _normalize_progress(raw: Any) -> Tuple[Optional[Dict[str, int]], Optional[datetime]]:
    if not isinstance(raw, dict):
        return None, None
    done, total = _int_or_none(raw.get("done")), _int_or_none(raw.get("total"))
    if done is None or total is None or total <= 0 or done < 0:
        return None, None
    return {"done": min(done, total), "total": total}, student_today._parse_ts(raw.get("last_at"))


def _progress(user_id: str, course_code: str) -> Tuple[Optional[Dict[str, int]], Optional[datetime]]:
    try:
        raw = _lesson_progress_for(user_id, course_code)
    except Exception as exc:  # noqa: BLE001
        # Progress is a decoration of the row; a failure hides it, never the course.
        logger.warning("[course] lesson progress failed: %s", exc.__class__.__name__)
        return None, None
    return _normalize_progress(raw)


def _progress_map(
    user_id: str,
    course_codes: List[str],
) -> Dict[str, Tuple[Optional[Dict[str, int]], Optional[datetime]]]:
    unique_codes = list(dict.fromkeys(str(c) for c in course_codes if c))
    if not user_id or not unique_codes:
        return {}
    if _lesson_progress_for is not _default_lesson_progress_for:
        return {code: _progress(user_id, code) for code in unique_codes}
    try:
        raw_by_code = _lesson_progress_batch(user_id, unique_codes)
    except Exception as exc:  # noqa: BLE001
        # Progress is a decoration of the row; a failure hides it, never the course.
        logger.warning("[course] lesson progress failed: %s", exc.__class__.__name__)
        return {}
    return {code: _normalize_progress(raw) for code, raw in raw_by_code.items()}


def _order_code_or_none(value: Any) -> Optional[str]:
    return value.strip() if isinstance(value, str) and value.strip() else None


def _latest_expiry_item(
    rows: List[Dict[str, Any]],
    *,
    prefer_renewable: bool = False,
) -> Tuple[Optional[datetime], Dict[str, Any]]:
    """Return ``(max_expires_dt_or_none_if_unlimited, representative_row)``.

    When ``prefer_renewable`` is set (expired courses only, Mục 1279 · D-1675),
    an expiry timestamp tie favors a row with ``can_renew`` truthy so the
    learner keeps the renewal link and matching credit balance.
    """
    far = datetime.max.replace(tzinfo=timezone.utc)
    floor = datetime.min.replace(tzinfo=timezone.utc)
    best_row = rows[0]
    best_key = (0, floor, 0)
    for row in rows:
        exp = student_today._parse_ts(row.get("expires_at"))
        renew_rank = 1 if (prefer_renewable and bool(row.get("can_renew"))) else 0
        key = (1, far, 0) if exp is None else (0, exp, renew_rank)
        if key >= best_key:
            best_key = key
            best_row = row
    return (None if best_key[0] == 1 else (best_key[1] if best_key[1] != floor else None)), best_row


def _sum_credits(rows: List[Dict[str, Any]]) -> Optional[int]:
    """Sum integer ``credits.balance`` across rows; ``None`` if no row has one."""
    values = [
        _int_or_none((r.get("credits") or {}).get("balance"))
        for r in rows
        if isinstance(r.get("credits"), dict)
    ]
    present = [v for v in values if v is not None]
    return sum(present) if present else None


def build_online(
    user_id: str,
    access: Optional[Dict[str, Any]],
    *,
    now: Optional[datetime] = None,
) -> Dict[str, Any]:
    """Online rows merged to one row per course_code (running first by
    days_left, then future-only by starts_at, then expired newest expiry first),
    the class and re-practice grants via ``granted_courses``, and the default
    selected course.

    Credits note (mig 384/385): ``next_credits`` mirrors ``credits.balance`` of
    the earliest future renewal term (the same number ``/account`` renders).
    ``carry_over`` is only settled by the lifecycle RPC *after* the previous
    term closes (``prev.credits_closed_at IS NOT NULL``), so before then a
    future term's balance is its own grant only; once carried, both surfaces
    reflect the carried credits."""
    from services import entitlements as ent

    clock = now if now is not None else datetime.now(timezone.utc)
    items = (access or {}).get("items") if isinstance(access, dict) else None
    if not isinstance(items, list):
        return {"online": [], "repractice": [], "selected": None}

    online_groups: Dict[str, List[Dict[str, Any]]] = {}
    for item in items:
        if not isinstance(item, dict) or not item.get("course_code"):
            continue
        code = str(item["course_code"])
        state = item.get("state")
        if item.get("kind") != "online" or state not in ("active", "expired"):
            continue  # revoked or unknown: not shown
        online_groups.setdefault(code, []).append(item)

    progress_by_code = _progress_map(user_id, list(online_groups.keys()))
    active: List[Tuple[Tuple, Dict[str, Any], Optional[datetime]]] = []
    future_only: List[Tuple[Tuple, Dict[str, Any]]] = []
    expired: List[Tuple[Tuple, Dict[str, Any]]] = []

    for code, group in online_groups.items():
        progress, last_at = progress_by_code.get(code, (None, None))
        running = []
        future = []
        exp_rows = []
        for item in group:
            if item.get("state") == "expired":
                exp_rows.append(item)
                continue
            starts = student_today._parse_ts(item.get("starts_at"))
            if starts is not None and starts > clock:
                future.append((starts, item))
            else:
                running.append(item)
        future.sort(key=lambda pair: pair[0])
        order_code = next(
            (oc for item in group if (oc := _order_code_or_none(item.get("renew_order_code")))),
            None,
        )

        # Every product of this course the learner holds: the link of a confirmed
        # order (/course?product=<slug>) must find the merged row by any of them.
        slugs = list(dict.fromkeys(
            str(item["product_slug"]) for item in group if item.get("product_slug")))

        if running:
            max_exp, latest_row = _latest_expiry_item(running + [r for _s, r in future])
            # Prefer a running row's title/slug; fall back to latest row.
            primary = running[0]
            days = ent.days_left(max_exp, clock) if max_exp is not None else None
            next_starts_at: Optional[str] = None
            next_credits: Optional[int] = None
            if future:
                next_row = future[0][1]
                next_starts_at = next_row.get("starts_at")
                raw_credits = next_row.get("credits") if isinstance(next_row.get("credits"), dict) else {}
                next_credits = _int_or_none(raw_credits.get("balance"))
            row = {
                "course_code": code,
                "product_slug": primary.get("product_slug") or latest_row.get("product_slug"),
                "product_slugs": slugs,
                "title": primary.get("title") or latest_row.get("title") or code,
                "state": "active",
                "starts_at": None,
                "days_left": days,
                "expires_at": latest_row.get("expires_at") if max_exp is not None else None,
                "can_renew": any(bool(r.get("can_renew")) for r in group),
                # COURSE-RENEW-PENDING-ORDER-1: an open renewal order on any term of this course.
                "renew_order_code": order_code,
                "progress": progress,
                # Sum ONLY currently usable (started, active) online grants for this course.
                "credits_left": _sum_credits(running),
                "next_starts_at": next_starts_at,
                "next_credits": next_credits,
            }
            active.append(((days is None, days or 0, row["title"]), row, last_at))
        elif future:
            earliest_start, first_future = future[0]
            max_exp, latest_row = _latest_expiry_item([r for _s, r in future])
            row = {
                "course_code": code,
                "product_slug": first_future.get("product_slug"),
                "product_slugs": slugs,
                "title": first_future.get("title") or code,
                "state": "active",
                "starts_at": first_future.get("starts_at"),
                "days_left": None,
                "expires_at": latest_row.get("expires_at") if max_exp is not None else None,
                "can_renew": False,
                "renew_order_code": order_code,
                "progress": progress,
                "credits_left": None,
                "next_starts_at": None,
                "next_credits": None,
            }
            future_only.append(((earliest_start, row["title"]), row))
        else:
            max_exp, latest_row = _latest_expiry_item(exp_rows, prefer_renewable=True)
            raw_credits = latest_row.get("credits") if isinstance(latest_row.get("credits"), dict) else {}
            row = {
                "course_code": code,
                "product_slug": latest_row.get("product_slug"),
                "product_slugs": slugs,
                "title": latest_row.get("title") or code,
                "state": "expired",
                "starts_at": None,
                "days_left": None,
                "expires_at": latest_row.get("expires_at"),
                "can_renew": bool(latest_row.get("can_renew")),
                "renew_order_code": order_code,
                "progress": progress,
                "credits_left": _int_or_none(raw_credits.get("balance")),
                "next_starts_at": None,
                "next_credits": None,
            }
            stamp = -max_exp.timestamp() if max_exp else 0.0
            expired.append(((max_exp is None, stamp, row["title"]), row))

    active.sort(key=lambda entry: entry[0])
    future_only.sort(key=lambda entry: entry[0])
    expired.sort(key=lambda entry: entry[0])
    online = (
        [row for _key, row, _at in active]
        + [row for _key, row in future_only]
        + [row for _key, row in expired]
    )
    studied = [(at, row["course_code"]) for _key, row, at in active if at is not None]
    if studied:
        selected = max(studied, key=lambda pair: pair[0])[1]
    elif active:
        selected = active[0][1]["course_code"]
    elif expired:
        selected = expired[0][1]["course_code"]
    else:
        selected = None
    return {"online": online, "repractice": granted_courses(items, clock), "selected": selected}


def build_other_products(catalog: Optional[List[Dict[str, Any]]],
                         owned_slugs: List[str]) -> List[Dict[str, Any]]:
    if not isinstance(catalog, list):
        return []
    owned = {slug for slug in owned_slugs if slug}
    rows = []
    for item in catalog:
        if not isinstance(item, dict) or not item.get("slug"):
            continue
        if item.get("status") not in ("open", "coming_soon") or item["slug"] in owned:
            continue
        rows.append({"slug": item["slug"], "title": item.get("title") or item["slug"],
                     "status": item["status"], "starts_at": item.get("expected_open_on")})
    return rows


# ── class group (FR-032) ──────────────────────────────────────────────────────


def _teacher_name(sb, cohort_id: str) -> Optional[str]:
    """cohorts.instructor_id (mig 441, G09-T24) -> users.display_name. The
    column is not on every database yet; any failure is "no name", never an
    error of the class block."""
    try:
        rows = (sb.table("cohorts").select("instructor_id").eq("id", cohort_id)
                .limit(1).execute().data) or []
        instructor = rows[0].get("instructor_id") if rows else None
        if not instructor:
            return None
        users = (sb.table("users").select("display_name").eq("id", instructor)
                 .limit(1).execute().data) or []
        name = (users[0].get("display_name") or "").strip() if users else ""
        return name or None
    except Exception as exc:  # noqa: BLE001
        logger.info("[course] teacher name unavailable: %s", exc.__class__.__name__)
        return None


def _class_for(user_id: str, account_name: str) -> Optional[Dict[str, Any]]:
    """The class shown on the page: active (not archived) classes in the same
    order as GET /api/class/me (the learner's primary class first, then by
    name). Imported in the body, like T13, to avoid an import cycle."""
    from routers.class_student import _student_for_user
    from services.class_membership_service import active_cohort_ids_for_student
    from database import thread_supabase_admin

    sb = thread_supabase_admin()  # own client per worker thread (PC-J05 D1b)
    student = _student_for_user(user_id, account_name)
    if not student:
        return None
    cohort_ids = active_cohort_ids_for_student(sb, student)
    if not cohort_ids:
        return None
    rows = (sb.table("cohorts").select("id, name, course_id")
            .in_("id", cohort_ids).execute().data) or []
    if not rows:
        return None
    primary = str(student.get("cohort_id") or "")
    rows.sort(key=lambda row: (str(row.get("id")) != primary, (row.get("name") or "").casefold()))
    first = rows[0]
    course_title = None
    if first.get("course_id"):
        crows = (sb.table("courses").select("id, name").eq("id", first["course_id"])
                 .limit(1).execute().data) or []
        course_title = crows[0].get("name") if crows else None
    return {
        "name": first.get("name"),
        "teacher_name": _teacher_name(sb, str(first.get("id"))),
        "course_title": course_title,
        "repractice": [],
    }


def _assigned_open_for(user_id: str, account_name: str, now: datetime) -> Tuple[int, bool]:
    """T13's count (`assigned_total_open`) from the read-only assignment view."""
    _has_class, rows, stale = student_today._visible_assignments_for(
        user_id, account_name, now, read_only=True
    )
    return student_today.build_assigned(rows, now)["assigned_total_open"], stale


# ── assembly ──────────────────────────────────────────────────────────────────


async def get_course_concurrent(user_id: str, *, account_name: str = "",
                                now: Optional[datetime] = None) -> Dict[str, Any]:
    now = now or datetime.now(timezone.utc)
    parts: Dict[str, Callable[[], Any]] = {
        "online": lambda: _courses_for(user_id, now),
        "other_products": _catalog_for,
        "class": lambda: _class_for(user_id, account_name),
        "assigned_open": lambda: _assigned_open_for(user_id, account_name, now),
    }
    def _timed_part(part_name: str, fn: Callable[[], Any]) -> Any:
        from services import server_timing
        _t0 = perf_counter()
        try:
            return fn()
        finally:
            server_timing.record_detail(f"course_{part_name}", (perf_counter() - _t0) * 1000)

    outcomes = await asyncio.gather(
        *(asyncio.to_thread(contextvars.copy_context().run, _timed_part, pname, fn)
          for pname, fn in parts.items()),
        return_exceptions=True,
    )
    for outcome in outcomes:
        if isinstance(outcome, BaseException) and not isinstance(outcome, Exception):
            raise outcome
    return await asyncio.to_thread(assemble_course, dict(zip(parts, outcomes)), user_id=user_id, now=now)


def assemble_course(
    results: Dict[str, Any],
    *,
    user_id: str,
    now: Optional[datetime] = None,
) -> Dict[str, Any]:
    clock = now or datetime.now(timezone.utc)
    degraded: List[str] = []

    def take(key: str, default: Any) -> Any:
        value = results.get(key)
        if isinstance(value, Exception):
            logger.warning("[course] part %s failed: %s", key, value.__class__.__name__)
            degraded.append(key)
            return default
        return value

    raw_online = take("online", None)
    online = build_online(user_id, raw_online, now=clock)
    owned_slugs = [row.get("product_slug") for row in online["online"]]
    raw_items = raw_online.get("items") if isinstance(raw_online, dict) else None
    if isinstance(raw_items, list):
        owned_slugs.extend(
            item.get("product_slug")
            for item in raw_items
            if isinstance(item, dict)
            and item.get("kind") == "online"
            and item.get("state") in ("active", "expired")
            and item.get("product_slug")
        )
    other = build_other_products(take("other_products", None), owned_slugs)
    klass = take("class", None)
    if isinstance(klass, dict):
        klass = {**klass, "repractice": online["repractice"]}
    assigned_open, stale = take("assigned_open", (0, False))
    if stale and "assigned_open" not in degraded:
        degraded.append("assigned_open")  # the count may miss the newest hand-in
    return {
        "online": online["online"],
        "other_products": other,
        "class": klass,
        # D-681: also here, because a learner can hold a grant without a class.
        "repractice": online["repractice"],
        "assigned_open": assigned_open,
        "has_online": bool(online["online"]),
        "has_class": klass is not None,
        "selected": online["selected"],
        "degraded": [key for key in _DEGRADABLE if key in degraded],
    }
