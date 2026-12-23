"""Learner notification sweep job (NOTIFY-0079 / G11-T10, Mục 750 PR 3).

Runs manually on staging for acceptance (NO Railway cron/service configured):

    python -m scripts.notification_sweep
    python -m scripts.notification_sweep --dry-run
    python -m scripts.notification_sweep --step overdue

Rules pinned by Mục 750 (D-926, D-912) & D-337:
  - Behind runtime flag ``notifications_enabled`` (default False). When off,
    every producer step skips and only ``purge`` runs.
  - Does NOT generate ``credits_low`` or ``credits_out`` (D-337).
  - Does NOT send email (email digests / staff broadcasts UI are deferred).
  - Missing source tables (e.g. mock exam events) degrade cleanly to
    ``{"skipped": "missing_table"}`` without failing the sweep.
  - Filters out inactive / erased / tombstoned accounts before emitting.
  - Validates every item before calling ``fn_notify_batch`` and splits failing
    chunks recursively down to size 1 so one bad item never drops a 500-item
    batch.
  - Never logs emails, names, amounts, order codes, or essay content.
"""

from __future__ import annotations

import argparse
import json
import logging
import os
import sys
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable, Iterable, Optional

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from database import supabase_admin  # noqa: E402
from services import notifications  # noqa: E402
from services.account_erasure import EMAIL_TOMBSTONE  # noqa: E402
from services.quiz_service import (  # noqa: E402
    COURSE_COMPLETION_SINGLE_ATTEMPT,
    course_completion_mode,
)

logger = logging.getLogger("notification_sweep")

VN_TZ = timezone(timedelta(hours=7))
BATCH_SIZE = 500
ID_CHUNK = 100
MAX_PARAMS_BYTES = 2000
MAX_DEDUPE_LEN = 200
MAX_GROUP_LEN = 200
_VALID_SEVERITIES = frozenset({"normal", "warning"})
_VALID_TARGET_TYPES = frozenset({
    "class_item",
    "writing_give",
    "essay",
    "order",
    "course",
    "course_test",
    "credits",
    "broadcast",
    "survey",
    "mock_exam",
    "mock_sitting",
})
_ORDER_EVENT_STATUSES = frozenset({
    "transfer_reported",
    "needs_info",
    "confirmed",
    "expired",
    "cancelled",
})
_ONLINE_ENTITLEMENT_SOURCES = frozenset({"enrollment_order", "admin_grant"})


def _env_int(name: str, default: int, *, minimum: int = 1) -> int:
    raw = os.getenv(name)
    if raw is None or not str(raw).strip():
        return default
    try:
        value = int(str(raw).strip())
    except ValueError:
        return default
    return max(minimum, value)


def _now_utc() -> datetime:
    return datetime.now(timezone.utc)


def _parse_ts(raw: Any) -> Optional[datetime]:
    if not raw:
        return None
    if isinstance(raw, datetime):
        return raw if raw.tzinfo else raw.replace(tzinfo=timezone.utc)
    text = str(raw).strip()
    if not text:
        return None
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


def _iso(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).isoformat()


def _epoch(dt: datetime) -> int:
    return int(dt.astimezone(timezone.utc).timestamp())


def _vn_day(dt: datetime) -> str:
    return dt.astimezone(VN_TZ).strftime("%Y-%m-%d")


def _is_uuid(raw: Any) -> bool:
    if not isinstance(raw, str) or not raw.strip():
        return False
    try:
        uuid.UUID(raw.strip())
    except (ValueError, AttributeError):
        return False
    return True


def _is_missing_relation(exc: Exception) -> bool:
    lower = str(exc).lower()
    return (
        "pgrst205" in lower
        or "42p01" in lower
        or "does not exist" in lower
        or "could not find the table" in lower
    )


def _is_missing_rpc(exc: Exception, rpc_name: str) -> bool:
    lower = str(exc).lower()
    return (
        rpc_name.lower() in lower
        and ("pgrst202" in lower or "42883" in lower or "does not exist" in lower)
    )


def _is_user_row_active(row: dict[str, Any]) -> bool:
    """Return False for erased, tombstoned, or inactive user rows."""
    if not row or not row.get("id"):
        return False
    if row.get("is_active") is not True:
        return False
    if row.get("deleted_at") is not None:
        return False
    email = row.get("email")
    if isinstance(email, str) and email.strip().lower() == EMAIL_TOMBSTONE.lower():
        return False
    return True


def _filter_active_user_ids(db: Any, user_ids: Iterable[str]) -> set[str]:
    unique = sorted({str(uid).strip() for uid in user_ids if _is_uuid(str(uid or ""))})
    if not unique:
        return set()
    active: set[str] = set()
    for start in range(0, len(unique), ID_CHUNK):
        chunk = unique[start:start + ID_CHUNK]
        rows = (
            db.table("users")
            .select("id, is_active, email")
            .in_("id", chunk)
            .execute()
            .data
            or []
        )
        for row in rows:
            if _is_user_row_active(row):
                active.add(str(row["id"]))
    return active


def _validate_item(item: dict[str, Any]) -> bool:
    if not isinstance(item, dict):
        return False
    if not _is_uuid(item.get("user_id")):
        return False
    kind = item.get("kind")
    if not isinstance(kind, str) or kind not in notifications.VALID_KINDS:
        return False
    # D-337: never emit credits_low or credits_out.
    if kind in ("credits_low", "credits_out"):
        return False
    severity = item.get("severity")
    if severity not in _VALID_SEVERITIES:
        return False
    target = item.get("target")
    if (
        not isinstance(target, dict)
        or target.get("type") not in _VALID_TARGET_TYPES
        or not isinstance(target.get("id"), str)
        or not target["id"].strip()
    ):
        return False
    dedupe = item.get("dedupe_key")
    if not isinstance(dedupe, str) or not (1 <= len(dedupe) <= MAX_DEDUPE_LEN):
        return False
    group_key = item.get("group_key")
    if group_key is not None and (not isinstance(group_key, str) or len(group_key) > MAX_GROUP_LEN):
        return False
    params = item.get("params")
    if not isinstance(params, dict):
        return False
    try:
        encoded = json.dumps(params, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    except (TypeError, ValueError):
        return False
    if len(encoded) > MAX_PARAMS_BYTES:
        return False
    return True


def _empty_counts() -> dict[str, int]:
    return {
        "created": 0,
        "grouped": 0,
        "duplicate": 0,
        "skipped_inactive": 0,
        "skipped_invalid": 0,
        "failed_items": 0,
    }


def _send_batch_resilient(db: Any, chunk: list[dict[str, Any]], counts: dict[str, int]) -> bool:
    """Call ``fn_notify_batch``; split recursively on failure so one bad item never poisons 500."""
    if not chunk:
        return True
    try:
        res = db.rpc("fn_notify_batch", {"p_items": chunk}).execute()
        data = getattr(res, "data", None) or {}
        counts["created"] += int(data.get("created") or 0)
        counts["grouped"] += int(data.get("grouped") or 0)
        counts["duplicate"] += int(data.get("duplicate") or 0)
        return True
    except Exception as exc:
        if _is_missing_rpc(exc, "fn_notify_batch"):
            return False
        if len(chunk) == 1:
            counts["failed_items"] += 1
            logger.warning(
                "[notify] item failed kind=%s err=%s",
                chunk[0].get("kind"),
                type(exc).__name__,
            )
            return True
        mid = len(chunk) // 2
        logger.warning(
            "[notify] batch split size=%d err=%s",
            len(chunk),
            type(exc).__name__,
        )
        ok_left = _send_batch_resilient(db, chunk[:mid], counts)
        if not ok_left:
            return False
        return _send_batch_resilient(db, chunk[mid:], counts)


def _emit_items(
    db: Any,
    items: list[dict[str, Any]],
    *,
    dry_run: bool,
) -> dict[str, Any]:
    counts = _empty_counts()
    if not items:
        return counts

    valid_items: list[dict[str, Any]] = []
    for item in items:
        if _validate_item(item):
            valid_items.append(item)
        else:
            counts["skipped_invalid"] += 1

    if not valid_items:
        return counts

    active_users = _filter_active_user_ids(db, (item["user_id"] for item in valid_items))
    eligible: list[dict[str, Any]] = []
    for item in valid_items:
        if str(item["user_id"]) in active_users:
            eligible.append(item)
        else:
            counts["skipped_inactive"] += 1

    if dry_run:
        counts["would_send"] = len(eligible)
        return counts

    for start in range(0, len(eligible), BATCH_SIZE):
        chunk = eligible[start:start + BATCH_SIZE]
        ok = _send_batch_resilient(db, chunk, counts)
        if not ok:
            return {"skipped": "missing_rpc", **counts}
    return counts


def _fetch_cohorts_map(db: Any, cohort_ids: Iterable[str]) -> dict[str, dict[str, Any]]:
    ids = sorted({str(cid) for cid in cohort_ids if cid})
    if not ids:
        return {}
    out: dict[str, dict[str, Any]] = {}
    for start in range(0, len(ids), ID_CHUNK):
        chunk = ids[start:start + ID_CHUNK]
        rows = (
            db.table("cohorts")
            .select("id, name, archived_at")
            .in_("id", chunk)
            .execute()
            .data
            or []
        )
        for row in rows:
            if row.get("id") and row.get("archived_at") is None:
                out[str(row["id"])] = row
    return out


def _fetch_students_map(db: Any, student_ids: Iterable[str]) -> dict[str, dict[str, Any]]:
    ids = sorted({str(sid) for sid in student_ids if sid})
    if not ids:
        return {}
    out: dict[str, dict[str, Any]] = {}
    for start in range(0, len(ids), ID_CHUNK):
        chunk = ids[start:start + ID_CHUNK]
        rows = (
            db.table("students")
            .select("id, user_id, archived_at")
            .in_("id", chunk)
            .execute()
            .data
            or []
        )
        for row in rows:
            if row.get("id") and row.get("user_id") and row.get("archived_at") is None:
                out[str(row["id"])] = row
    return out


def _fetch_assignment_items(
    db: Any,
    assignment_ids: Iterable[str],
    *,
    only_unsubmitted: bool,
) -> list[dict[str, Any]]:
    ids = sorted({str(aid) for aid in assignment_ids if aid})
    if not ids:
        return []
    out: list[dict[str, Any]] = []
    for start in range(0, len(ids), ID_CHUNK):
        chunk = ids[start:start + ID_CHUNK]
        q = (
            db.table("class_assignment_items")
            .select("id, assignment_id, student_id, submitted_at")
            .in_("assignment_id", chunk)
        )
        if only_unsubmitted:
            q = q.is_("submitted_at", "null")
        out.extend(q.execute().data or [])
    return out


def _fetch_published_assignments(db: Any, *, due_gte: Optional[datetime] = None, due_lte: Optional[datetime] = None) -> list[dict[str, Any]]:
    q = (
        db.table("class_assignments")
        .select("id, cohort_id, skill, title, due_at, publish_at, created_at, status, content_config")
        .eq("status", "published")
    )
    if due_gte is not None:
        q = q.gte("due_at", _iso(due_gte))
    if due_lte is not None:
        q = q.lte("due_at", _iso(due_lte))
    return list(q.execute().data or [])


def _assignment_item_events(
    db: Any,
    *,
    assignments: list[dict[str, Any]],
    only_unsubmitted: bool,
    exclude_single_attempt_closed: bool,
    build_item: Callable[[dict[str, Any], dict[str, Any], dict[str, Any], str], dict[str, Any]],
    dry_run: bool,
) -> dict[str, Any]:
    if not assignments:
        return _empty_counts()
    cohorts = _fetch_cohorts_map(db, (a.get("cohort_id") for a in assignments))
    open_assignments: dict[str, dict[str, Any]] = {}
    for a in assignments:
        cid = str(a.get("cohort_id") or "")
        if cid not in cohorts:
            continue
        if (
            exclude_single_attempt_closed
            and a.get("skill") == "course"
            and course_completion_mode(a) == COURSE_COMPLETION_SINGLE_ATTEMPT
        ):
            continue
        if a.get("id"):
            open_assignments[str(a["id"])] = a
    if not open_assignments:
        return _empty_counts()

    rows = _fetch_assignment_items(db, open_assignments.keys(), only_unsubmitted=only_unsubmitted)
    students = _fetch_students_map(db, (r.get("student_id") for r in rows))
    items: list[dict[str, Any]] = []
    for row in rows:
        student = students.get(str(row.get("student_id") or ""))
        if not student:
            continue
        assignment = open_assignments.get(str(row.get("assignment_id") or ""))
        if not assignment:
            continue
        cohort = cohorts.get(str(assignment.get("cohort_id") or ""))
        if not cohort:
            continue
        uid = str(student["user_id"])
        items.append(build_item(row, assignment, cohort, uid))
    return _emit_items(db, items, dry_run=dry_run)


def step_assignment_new(db: Any, now: datetime, dry_run: bool) -> dict[str, Any]:
    lookback_h = _env_int("NOTIFY_SWEEP_LOOKBACK_HOURS", 48)
    floor = now - timedelta(hours=lookback_h)
    recent: list[dict[str, Any]] = []
    for a in _fetch_published_assignments(db):
        pub_at = _parse_ts(a.get("publish_at")) or _parse_ts(a.get("created_at"))
        if pub_at is None or pub_at < floor or pub_at > now:
            continue
        recent.append({**a, "_effective_publish_at": pub_at})

    def _build_class(row: dict[str, Any], a: dict[str, Any], cohort: dict[str, Any], uid: str) -> dict[str, Any]:
        aid = str(a["id"])
        cid = str(a["cohort_id"])
        pub_at: datetime = a["_effective_publish_at"]
        params: dict[str, Any] = {
            "assignment_title": str(a.get("title") or "Bài tập")[:120],
            "cohort_name": str(cohort.get("name") or "")[:120],
        }
        if a.get("due_at"):
            params["due_at"] = str(a["due_at"])
        return {
            "user_id": uid,
            "kind": "assignment_new",
            "severity": "normal",
            "target": {"type": "class_item", "id": aid},
            "params": params,
            "group_key": f"cohort:{cid}:day:{_vn_day(pub_at)}",
            "dedupe_key": f"asg:{aid}:{uid}:new",
        }

    counts = _assignment_item_events(
        db,
        assignments=recent,
        only_unsubmitted=False,
        exclude_single_attempt_closed=False,
        build_item=_build_class,
        dry_run=dry_run,
    )

    try:
        wg_rows = (
            db.table("writing_assignments")
            .select("id, student_id, cohort_id, title, due_at, created_at")
            .gte("created_at", _iso(floor))
            .lte("created_at", _iso(now))
            .execute()
            .data
            or []
        )
    except Exception as exc:
        if _is_missing_relation(exc):
            return counts
        raise

    if wg_rows:
        cohorts = _fetch_cohorts_map(db, (r.get("cohort_id") for r in wg_rows))
        students = _fetch_students_map(db, (r.get("student_id") for r in wg_rows))
        wg_items: list[dict[str, Any]] = []
        for row in wg_rows:
            cid = str(row.get("cohort_id") or "")
            cohort = cohorts.get(cid)
            student = students.get(str(row.get("student_id") or ""))
            pub_at = _parse_ts(row.get("created_at"))
            if not cohort or not student or pub_at is None:
                continue
            uid = str(student["user_id"])
            gid = str(row["id"])
            params = {
                "assignment_title": str(row.get("title") or "Bài viết")[:120],
                "cohort_name": str(cohort.get("name") or "")[:120],
            }
            if row.get("due_at"):
                params["due_at"] = str(row["due_at"])
            wg_items.append({
                "user_id": uid,
                "kind": "assignment_new",
                "severity": "normal",
                "target": {"type": "writing_give", "id": gid},
                "params": params,
                "group_key": f"cohort:{cid}:day:{_vn_day(pub_at)}",
                "dedupe_key": f"wg:{gid}:{uid}:new",
            })
        wg_counts = _emit_items(db, wg_items, dry_run=dry_run)
        if "skipped" in wg_counts:
            return wg_counts
        for k, v in wg_counts.items():
            if isinstance(v, int):
                counts[k] = counts.get(k, 0) + v
    return counts


def step_due_soon(db: Any, now: datetime, dry_run: bool) -> dict[str, Any]:
    soon_h = _env_int("NOTIFY_DUE_SOON_HOURS", 24)
    ceiling = now + timedelta(hours=soon_h)
    assignments = [
        a for a in _fetch_published_assignments(db, due_gte=now, due_lte=ceiling)
        if (due := _parse_ts(a.get("due_at"))) is not None and due > now
    ]

    def _build(row: dict[str, Any], a: dict[str, Any], _cohort: dict[str, Any], uid: str) -> dict[str, Any]:
        due = _parse_ts(a["due_at"])
        assert due is not None
        iid = str(row["id"])
        return {
            "user_id": uid,
            "kind": "due_soon",
            "severity": "normal",
            "target": {"type": "class_item", "id": str(a["id"])},
            "params": {
                "assignment_title": str(a.get("title") or "Bài tập")[:120],
                "due_at": str(a["due_at"]),
            },
            "group_key": f"due:{_vn_day(due)}",
            "dedupe_key": f"item:{iid}:due_soon:{_epoch(due)}",
        }

    return _assignment_item_events(
        db,
        assignments=assignments,
        only_unsubmitted=True,
        exclude_single_attempt_closed=False,
        build_item=_build,
        dry_run=dry_run,
    )


def step_overdue(db: Any, now: datetime, dry_run: bool) -> dict[str, Any]:
    lookback_h = _env_int("NOTIFY_SWEEP_LOOKBACK_HOURS", 48)
    floor = now - timedelta(hours=lookback_h)
    assignments = [
        a for a in _fetch_published_assignments(db, due_gte=floor, due_lte=now)
        if (due := _parse_ts(a.get("due_at"))) is not None and floor <= due < now
    ]

    def _build(row: dict[str, Any], a: dict[str, Any], _cohort: dict[str, Any], uid: str) -> dict[str, Any]:
        due = _parse_ts(a["due_at"])
        assert due is not None
        iid = str(row["id"])
        return {
            "user_id": uid,
            "kind": "overdue",
            "severity": "warning",
            "target": {"type": "class_item", "id": str(a["id"])},
            "params": {
                "assignment_title": str(a.get("title") or "Bài tập")[:120],
                "due_at": str(a["due_at"]),
            },
            "group_key": None,
            "dedupe_key": f"item:{iid}:overdue:{_epoch(due)}",
        }

    return _assignment_item_events(
        db,
        assignments=assignments,
        only_unsubmitted=True,
        exclude_single_attempt_closed=True,
        build_item=_build,
        dry_run=dry_run,
    )


def step_result_ready(db: Any, now: datetime, dry_run: bool) -> dict[str, Any]:
    lookback_h = _env_int("NOTIFY_SWEEP_LOOKBACK_HOURS", 48)
    floor = now - timedelta(hours=lookback_h)
    rows = (
        db.table("writing_essays")
        .select("id, user_id, task_type, delivered_at, status, deleted_at")
        .eq("status", "delivered")
        .is_("deleted_at", "null")
        .gte("delivered_at", _iso(floor))
        .lte("delivered_at", _iso(now))
        .execute()
        .data
        or []
    )
    items: list[dict[str, Any]] = []
    for row in rows:
        eid = row.get("id")
        uid = row.get("user_id")
        ts = _parse_ts(row.get("delivered_at"))
        if not eid or not uid or ts is None:
            continue
        task = str(row.get("task_type") or "Writing")[:40]
        items.append({
            "user_id": str(uid),
            "kind": "result_ready",
            "severity": "normal",
            "target": {"type": "essay", "id": str(eid)},
            "params": {"task_label": task},
            "group_key": f"results:{_vn_day(ts)}",
            "dedupe_key": f"essay:{eid}:delivered",
        })
    return _emit_items(db, items, dry_run=dry_run)


def step_course_test_released(db: Any, now: datetime, dry_run: bool) -> dict[str, Any]:
    lookback_h = _env_int("NOTIFY_SWEEP_LOOKBACK_HOURS", 48)
    floor = now - timedelta(hours=lookback_h)
    try:
        rows = (
            db.table("course_result_releases")
            .select("id, user_id, assignment_id, test_title, level, created_at")
            .gte("created_at", _iso(floor))
            .lte("created_at", _iso(now))
            .execute()
            .data
            or []
        )
    except Exception as exc:
        if _is_missing_relation(exc):
            return {"skipped": "missing_table"}
        raise
    items: list[dict[str, Any]] = []
    for row in rows:
        rid = row.get("id")
        uid = row.get("user_id")
        if not rid or not uid:
            continue
        items.append({
            "user_id": str(uid),
            "kind": "course_test_released",
            "severity": "normal",
            "target": {"type": "course_test", "id": str(row.get("assignment_id") or rid)},
            "params": {
                "test_title": str(row.get("test_title") or "Bài kiểm tra")[:120],
                "level": str(row.get("level") or "")[:40],
            },
            "group_key": None,
            "dedupe_key": f"ctr:{rid}",
        })
    return _emit_items(db, items, dry_run=dry_run)


def step_enrollment_order(db: Any, now: datetime, dry_run: bool) -> dict[str, Any]:
    lookback_h = _env_int("NOTIFY_SWEEP_LOOKBACK_HOURS", 48)
    floor = now - timedelta(hours=lookback_h)
    try:
        events = (
            db.table("enrollment_order_events")
            .select("id, order_id, to_status, created_at")
            .gte("created_at", _iso(floor))
            .lte("created_at", _iso(now))
            .execute()
            .data
            or []
        )
    except Exception as exc:
        if _is_missing_relation(exc):
            return {"skipped": "missing_table"}
        raise
    relevant = [e for e in events if e.get("to_status") in _ORDER_EVENT_STATUSES and e.get("order_id")]
    if not relevant:
        return _empty_counts()

    order_ids = sorted({str(e["order_id"]) for e in relevant})
    orders: dict[str, dict[str, Any]] = {}
    for start in range(0, len(order_ids), ID_CHUNK):
        chunk = order_ids[start:start + ID_CHUNK]
        try:
            res = (
                db.table("enrollment_orders")
                .select("id, user_id, order_code, product_id")
                .in_("id", chunk)
                .execute()
                .data
                or []
            )
        except Exception as exc:
            if _is_missing_relation(exc):
                return {"skipped": "missing_table"}
            raise
        for row in res:
            if row.get("id"):
                orders[str(row["id"])] = row

    items: list[dict[str, Any]] = []
    for ev in relevant:
        order = orders.get(str(ev["order_id"]))
        if not order or not order.get("user_id"):
            continue
        to_status = str(ev["to_status"])
        order_code = str(order.get("order_code") or ev["order_id"])
        items.append({
            "user_id": str(order["user_id"]),
            "kind": "enrollment_order",
            "severity": "warning" if to_status == "needs_info" else "normal",
            "target": {"type": "order", "id": order_code},
            "params": {
                "order_code": order_code[:40],
                "to_status": to_status,
            },
            "group_key": None,
            "dedupe_key": f"orderev:{ev['id']}",
        })
    return _emit_items(db, items, dry_run=dry_run)


def step_credits_granted(db: Any, now: datetime, dry_run: bool) -> dict[str, Any]:
    """Emit ``credits_granted`` ONLY for ``reason='grant_extra'`` (zero credits_low/out per D-337)."""
    lookback_h = _env_int("NOTIFY_SWEEP_LOOKBACK_HOURS", 48)
    floor = now - timedelta(hours=lookback_h)
    try:
        rows = (
            db.table("credit_ledger")
            .select("id, user_id, entitlement_id, delta, reason, created_at")
            .eq("reason", "grant_extra")
            .gte("created_at", _iso(floor))
            .lte("created_at", _iso(now))
            .execute()
            .data
            or []
        )
    except Exception as exc:
        if _is_missing_relation(exc):
            return {"skipped": "missing_table"}
        raise
    items: list[dict[str, Any]] = []
    for row in rows:
        lid = row.get("id")
        uid = row.get("user_id")
        delta = row.get("delta")
        if not lid or not uid or not isinstance(delta, int) or delta <= 0:
            continue
        items.append({
            "user_id": str(uid),
            "kind": "credits_granted",
            "severity": "normal",
            "target": {"type": "credits", "id": str(row.get("entitlement_id") or lid)},
            "params": {"credits": delta},
            "group_key": None,
            "dedupe_key": f"ledger:{lid}",
        })
    return _emit_items(db, items, dry_run=dry_run)


def _online_entitlement_items(
    db: Any,
    *,
    kind: str,
    window_start: datetime,
    window_end: datetime,
    include_start: bool,
    dry_run: bool,
) -> dict[str, Any]:
    try:
        rows = (
            db.table("entitlements")
            .select("id, user_id, product_id, course_id, source, status, expires_at")
            .eq("status", "active")
            .execute()
            .data
            or []
        )
    except Exception as exc:
        if _is_missing_relation(exc):
            return {"skipped": "missing_table"}
        raise

    if not rows:
        return _empty_counts()

    # Load online products so offline class learners never receive course_expiring/expired (FR-009).
    product_ids = sorted({str(r["product_id"]) for r in rows if r.get("product_id")})
    online_products: dict[str, dict[str, Any]] = {}
    for start in range(0, len(product_ids), ID_CHUNK):
        chunk = product_ids[start:start + ID_CHUNK]
        try:
            prods = (
                db.table("course_products")
                .select("id, kind, slug, title")
                .in_("id", chunk)
                .execute()
                .data
                or []
            )
        except Exception as exc:
            if _is_missing_relation(exc):
                return {"skipped": "missing_table"}
            raise
        for prod in prods:
            if prod.get("id") and prod.get("kind") == "online":
                online_products[str(prod["id"])] = prod

    latest_expiry: dict[tuple[str, str], datetime] = {}
    for row in rows:
        uid = str(row.get("user_id") or "")
        cid = str(row.get("course_id") or "")
        exp = _parse_ts(row.get("expires_at"))
        if not uid or not cid or exp is None:
            continue
        key = (uid, cid)
        if key not in latest_expiry or exp > latest_expiry[key]:
            latest_expiry[key] = exp

    items: list[dict[str, Any]] = []
    suffix = "expiring" if kind == "course_expiring" else "expired"
    for row in rows:
        if row.get("source") not in _ONLINE_ENTITLEMENT_SOURCES:
            continue
        prod = online_products.get(str(row.get("product_id") or ""))
        if not prod:
            continue
        uid = str(row.get("user_id") or "")
        cid = str(row.get("course_id") or "")
        exp = _parse_ts(row.get("expires_at"))
        if not uid or not cid or exp is None:
            continue
        if include_start:
            in_window = window_start <= exp <= window_end
        else:
            in_window = window_start < exp <= window_end
        if not in_window:
            continue
        if latest_expiry.get((uid, cid), exp) > exp:
            continue
        slug = str(prod.get("slug") or cid)
        params: dict[str, Any] = {
            "product_title": str(prod.get("title") or "Khoá học")[:120],
            "product_slug": slug[:80],
        }
        if kind == "course_expiring":
            params["expires_at"] = str(row["expires_at"])
        items.append({
            "user_id": uid,
            "kind": kind,
            "severity": "warning",
            "target": {"type": "course", "id": slug},
            "params": params,
            "group_key": None,
            "dedupe_key": f"ent:{row['id']}:{suffix}:{_epoch(exp)}",
        })
    return _emit_items(db, items, dry_run=dry_run)


def step_course_expiring(db: Any, now: datetime, dry_run: bool) -> dict[str, Any]:
    days = _env_int("NOTIFY_EXPIRING_DAYS", 7)
    return _online_entitlement_items(
        db,
        kind="course_expiring",
        window_start=now,
        window_end=now + timedelta(days=days),
        include_start=False,
        dry_run=dry_run,
    )


def step_course_expired(db: Any, now: datetime, dry_run: bool) -> dict[str, Any]:
    lookback_h = _env_int("NOTIFY_SWEEP_LOOKBACK_HOURS", 48)
    return _online_entitlement_items(
        db,
        kind="course_expired",
        window_start=now - timedelta(hours=lookback_h),
        window_end=now,
        include_start=True,
        dry_run=dry_run,
    )


def step_mock_exams(db: Any, now: datetime, dry_run: bool) -> dict[str, Any]:
    """Emit mock exam notifications; skips cleanly when mock_exam_events/audiences are absent."""
    lookback_h = _env_int("NOTIFY_SWEEP_LOOKBACK_HOURS", 48)
    floor = now - timedelta(hours=lookback_h)
    try:
        events = (
            db.table("mock_exam_events")
            .select("id, exam_id, user_id, sitting_id, kind, exam_title, closes_at, created_at")
            .gte("created_at", _iso(floor))
            .lte("created_at", _iso(now))
            .execute()
            .data
            or []
        )
    except Exception as exc:
        if _is_missing_relation(exc):
            return {"skipped": "missing_table"}
        raise
    items: list[dict[str, Any]] = []
    for ev in events:
        kind = str(ev.get("kind") or "")
        uid = ev.get("user_id")
        exam_id = ev.get("exam_id")
        ts = _parse_ts(ev.get("created_at"))
        if not uid or not exam_id or ts is None:
            continue
        if kind not in ("mock_assigned", "mock_closing", "mock_result"):
            continue
        target_type = "mock_sitting" if kind == "mock_result" else "mock_exam"
        target_id = str(ev.get("sitting_id") or exam_id) if kind == "mock_result" else str(exam_id)
        params: dict[str, Any] = {"exam_title": str(ev.get("exam_title") or "Mock test")[:120]}
        if ev.get("closes_at"):
            params["closes_at"] = str(ev["closes_at"])
        items.append({
            "user_id": str(uid),
            "kind": kind,
            "severity": "warning" if kind == "mock_closing" else "normal",
            "target": {"type": target_type, "id": target_id},
            "params": params,
            "group_key": None,
            "dedupe_key": f"mock:{exam_id}:{uid}:{kind}:{_epoch(ts)}",
        })
    return _emit_items(db, items, dry_run=dry_run)


def step_purge(db: Any, now: datetime, dry_run: bool) -> dict[str, Any]:
    _ = now
    days = _env_int("NOTIFY_RETENTION_DAYS", 90)
    if dry_run:
        return {"skipped": "dry_run", "retention_days": days}
    try:
        res = db.rpc("fn_notifications_purge", {"p_days": days}).execute()
        data = getattr(res, "data", None)
        return {"purged": data if data is not None else 0, "retention_days": days}
    except Exception as exc:
        if _is_missing_rpc(exc, "fn_notifications_purge"):
            return {"skipped": "missing_rpc"}
        raise


STEPS: dict[str, Callable[[Any, datetime, bool], dict[str, Any]]] = {
    "assignment_new": step_assignment_new,
    "due_soon": step_due_soon,
    "overdue": step_overdue,
    "result_ready": step_result_ready,
    "course_test_released": step_course_test_released,
    "enrollment_order": step_enrollment_order,
    "credits_granted": step_credits_granted,
    "course_expiring": step_course_expiring,
    "course_expired": step_course_expired,
    "mock_exams": step_mock_exams,
    "purge": step_purge,
}


def run_sweep(
    db: Any = None,
    *,
    now: Optional[datetime] = None,
    dry_run: bool = False,
    only_step: Optional[str] = None,
) -> tuple[dict[str, dict[str, Any]], int]:
    """Execute sweep steps independently. Returns ``(results_by_step, exit_code)``."""
    client = db if db is not None else supabase_admin
    ts = now if now is not None else _now_utc()
    enabled = notifications.is_notifications_enabled()

    if only_step is not None:
        if only_step not in STEPS:
            raise ValueError(f"Unknown step: {only_step}")
        selected = [only_step]
    else:
        selected = list(STEPS.keys())

    results: dict[str, dict[str, Any]] = {}
    exit_code = 0
    for name in selected:
        if not enabled and name != "purge":
            results[name] = {"skipped": "flag_disabled"}
            logger.info("[notify] step=%s skipped=flag_disabled", name)
            continue
        try:
            out = STEPS[name](client, ts, dry_run)
            results[name] = out
            logger.info(
                "[notify] step=%s created=%s grouped=%s duplicate=%s skipped=%s",
                name,
                out.get("created", 0),
                out.get("grouped", 0),
                out.get("duplicate", 0),
                out.get("skipped", "-"),
            )
        except Exception as exc:
            exit_code = 1
            results[name] = {"error": type(exc).__name__}
            logger.error("[notify] step=%s error=%s", name, type(exc).__name__)
    return results, exit_code


def main(argv: Optional[list[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Run learner notification sweep (manual CLI).")
    parser.add_argument("--dry-run", action="store_true", help="Compute counts without writing.")
    parser.add_argument("--step", choices=sorted(STEPS.keys()), default=None, help="Run one step only.")
    args = parser.parse_args(argv)

    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    results, code = run_sweep(dry_run=args.dry_run, only_step=args.step)
    print(json.dumps(results, ensure_ascii=False, sort_keys=True))
    return code


if __name__ == "__main__":
    raise SystemExit(main())
