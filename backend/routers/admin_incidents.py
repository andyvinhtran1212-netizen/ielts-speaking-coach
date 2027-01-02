"""Incident inbox API (ADMINIA-0074 FR-070, FR-071; plan 5.4; G09-T07). Admin only.

* ``GET  /admin/incidents/groups?source=&status=open&sort=learners&page=``
  — groups of the three sources, 25 a page, default open (Mới + Đang xem)
  sorted by learners affected, then last record.
* ``GET  /admin/incidents/groups/{source}/{fingerprint}`` — one group: plain
  description, impact, learners (profile refs), collapsed technical block,
  notes.
* ``POST /admin/incidents/groups/bulk`` — claim · resolve · ignore · reopen
  many groups. Each group carries the ``expected_count`` the page showed; a
  group whose count changed since is not touched and comes back as a 409
  conflict. For a source cut at the scan limit the count can move without a
  new record, so there the check is ``expected_last_at`` instead: only a
  record newer than the page showed is a conflict. Every group conflicted →
  HTTP 409. Closing stores the checked snapshot's newest record as the
  group's watermark, so a record written after the check reopens it.

Closing an ``errors`` group (resolve) or a ``feedback`` group (resolve or
ignore) also closes its open source rows, and reopening a feedback group opens
the ones it closed. Row writes that failed are listed in ``dismiss_failed``.

Grouping rules and states: ``services.error_log_grouping`` and
``services.incident_inbox``. The ``incident_group_action`` log line records
the action and counts, never note text.
"""

from __future__ import annotations

import asyncio
import logging
from datetime import datetime, timedelta, timezone
from typing import Literal, Optional

from fastapi import APIRouter, Header, HTTPException, Query
from fastapi.responses import JSONResponse

from models.admin_incidents import (
    IncidentBulkIn,
    IncidentBulkOut,
    IncidentGroupDetail,
    IncidentGroupsOut,
)
from routers.admin import require_admin
from services import incident_inbox as inbox
from services import ops_thresholds
from services.access_code_gen import is_uncertain_write_error
from services.error_log_grouping import SOURCES, Group

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/admin/incidents", tags=["admin-incidents"])

_LEARNER_LIST_MAX = 50


async def _thresholds() -> Optional[dict]:
    try:
        return await ops_thresholds.get()
    except ops_thresholds.ThresholdsUnavailable:
        logger.warning("incident inbox: thresholds unavailable; overdue flags off")
        return None


_WINDOW_DELTAS: dict[str, Optional[timedelta]] = {
    "24h": timedelta(hours=24),
    "7d": timedelta(days=7),
    "14d": timedelta(days=14),
    "all": None,
}


def _cutoff_for(window: str, now: datetime) -> Optional[datetime]:
    delta = _WINDOW_DELTAS.get(window)
    return now - delta if delta is not None else None


def _source_is_at_least(source: str, snap: inbox.Snapshot, cutoff: Optional[datetime]) -> bool:
    if source not in snap.truncated:
        return False
    if source != "errors":
        return True
    if cutoff is None or snap.errors_oldest_first_read is None:
        return True
    return cutoff < snap.errors_oldest_first_read


def _sort_key(sort: str, window_stats_by_key: dict[tuple[str, str], tuple[int, int]]):
    def key(g: Group):
        wc, wl = window_stats_by_key[(g.source, g.fingerprint)]
        if sort == "last":
            return (g.last_at or "", wl)
        if sort == "count":
            return (wc, g.last_at or "")
        return (wl, g.last_at or "")
    return key


def _item(
    group: Group,
    stored: Optional[dict],
    thresholds,
    now: datetime,
    names: dict,
    *,
    snap: inbox.Snapshot,
    window_cutoff: Optional[datetime] = None,
    web_sha: Optional[str] = None,
) -> dict:
    status, reopened = inbox.effective_status(group, stored)
    claimed = (stored or {}).get("claimed_by") if status == "in_review" else None
    count_24h, learners_24h = inbox.window_stats(group, now - timedelta(hours=24), snap.staff_ids)
    count_7d, learners_7d = inbox.window_stats(group, now - timedelta(days=7), snap.staff_ids)
    window_count, window_learners = inbox.window_stats(group, window_cutoff, snap.staff_ids)
    return {
        "source": group.source, "fingerprint": group.fingerprint, "title": group.title,
        "area": group.area, "level": group.level, "count": group.count,
        "learners": len(group.learner_ids),
        "count_24h": count_24h, "learners_24h": learners_24h,
        "count_7d": count_7d, "learners_7d": learners_7d,
        "window_count": window_count, "window_learners": window_learners,
        "is_at_least": _source_is_at_least(group.source, snap, window_cutoff),
        "is_at_least_7d": _source_is_at_least(group.source, snap, now - timedelta(days=7)),
        "is_at_least_total": _source_is_at_least(group.source, snap, None),
        "on_current_release": inbox.on_current_release(
            group, backend_sha=inbox.backend_release(), web_sha=web_sha,
        ),
        "first_at": group.first_at, "last_at": group.last_at,
        "status": status, "claimed_by_name": names.get(str(claimed)) if claimed else None,
        "overdue": inbox.is_overdue(group, stored, status, reopened, thresholds, now),
    }


def _matches(status: str, wanted: str) -> bool:
    if wanted == "all":
        return True
    if wanted == "open":
        return status in inbox.OPEN_STATUSES
    return status == wanted


@router.get("/groups", response_model=IncidentGroupsOut)
async def list_groups(
    authorization: Optional[str] = Header(default=None),
    source: Optional[Literal["errors", "grading", "feedback"]] = None,
    origin: Optional[Literal["backend", "frontend"]] = None,
    level: Optional[Literal["error", "warning", "info"]] = None,
    status: Literal["open", "new", "in_review", "resolved", "ignored", "all"] = "open",
    sort: Literal["learners", "last", "count"] = "learners",
    window: Literal["24h", "7d", "14d", "all"] = "all",
    web_release: Optional[str] = Query(default=None),
    page: int = Query(default=1, ge=1, le=10_000),
):
    await require_admin(authorization)
    snap = await asyncio.to_thread(inbox.snapshot)
    try:
        stored = await asyncio.to_thread(inbox.stored_states)
    except Exception as exc:
        logger.exception("incident inbox: incident_groups read failed")
        raise HTTPException(503, {"code": "incident_state_unavailable",
                                  "message": "Chưa tải được trạng thái sự cố. Thử lại sau ít phút."}) from exc
    thresholds = await _thresholds()
    now = datetime.now(timezone.utc)
    cutoff = _cutoff_for(window, now)
    web_sha = inbox.normalize_release(web_release)

    counts = {s: (None if s in snap.sources_failed else 0) for s in SOURCES}
    chosen: list[Group] = []
    stats_by_key: dict[tuple[str, str], tuple[int, int]] = {}
    for key, group in snap.groups.items():
        state, _ = inbox.effective_status(group, stored.get(key))
        if state in inbox.OPEN_STATUSES:
            counts[group.source] += 1
        if (source is not None and group.source != source) or not _matches(state, status):
            continue
        if origin is not None and (group.source != "errors" or group.technical.get("origin") != origin):
            continue
        if level is not None and group.level != level:
            continue
        wc, wl = inbox.window_stats(group, cutoff, snap.staff_ids)
        if window != "all" and wc == 0:
            continue
        stats_by_key[key] = (wc, wl)
        chosen.append(group)
    chosen.sort(key=_sort_key(sort, stats_by_key), reverse=True)
    start = (page - 1) * inbox.PAGE_SIZE
    page_groups = chosen[start:start + inbox.PAGE_SIZE]

    claimer_ids = {(stored.get((g.source, g.fingerprint)) or {}).get("claimed_by") for g in page_groups}
    names = await asyncio.to_thread(inbox.user_names, [i for i in claimer_ids if i]) if any(claimer_ids) else {}
    try:
        review_open: Optional[int] = await asyncio.to_thread(inbox.review_items_open)
    except Exception:
        logger.exception("incident inbox: review_items_open count failed")
        review_open = None

    at_least_sources = [s for s in SOURCES if _source_is_at_least(s, snap, cutoff)]
    return {
        "items": [
            _item(
                g, stored.get((g.source, g.fingerprint)), thresholds, now, names,
                snap=snap, window_cutoff=cutoff, web_sha=web_sha,
            )
            for g in page_groups
        ],
        "total": len(chosen), "page": page, "page_size": inbox.PAGE_SIZE,
        "counts": counts, "review_items_open": review_open,
        "sources_failed": snap.sources_failed,
        "truncated": bool(snap.truncated), "sources_truncated": snap.truncated,
        "window": window, "at_least_sources": at_least_sources,
        "generated_at": now.isoformat(),
    }


def _description(group: Group) -> str:
    learners = len(group.learner_ids)
    impact = f"{group.count} lần ghi nhận, {learners} học viên bị ảnh hưởng."
    if group.source == "grading" and group.recovered_count > 0:
        impact += f" Trong đó {group.recovered_count} lần học viên đã làm lại được và có điểm."
    tech = group.technical
    if group.source == "errors":
        where = f" ở {tech['path']}" if tech.get("path") else ""
        side = "giao diện" if tech.get("origin") == "frontend" else "máy chủ"
        return f"Lỗi {side}{where}: \"{group.title}\". {impact}"
    if group.source == "grading":
        return f"Bài Speaking ({group.area.removeprefix('Chấm Speaking · ')}) dừng ở bước {tech.get('step')}. {impact}"
    return f"Học viên gửi phản hồi \"{group.title}\". {impact}"


@router.get("/groups/{source}/{fingerprint}", response_model=IncidentGroupDetail)
async def group_detail(
    source: Literal["errors", "grading", "feedback"],
    fingerprint: str,
    authorization: Optional[str] = Header(default=None),
    web_release: Optional[str] = Query(default=None),
):
    await require_admin(authorization)
    snap = await asyncio.to_thread(inbox.snapshot, (source,))
    if source in snap.sources_failed:
        raise HTTPException(503, {"code": "source_unavailable",
                                  "message": "Chưa tải được nguồn sự cố này. Thử lại sau ít phút."})
    group = snap.groups.get((source, fingerprint))
    try:
        stored = (await asyncio.to_thread(inbox.stored_states, [(source, fingerprint)])).get((source, fingerprint))
        notes = await asyncio.to_thread(inbox.notes, source, fingerprint) if stored else []
    except Exception as exc:
        logger.exception("incident inbox: group state read failed")
        raise HTTPException(503, {"code": "incident_state_unavailable",
                                  "message": "Chưa tải được trạng thái sự cố. Thử lại sau ít phút."}) from exc
    if group is None:
        if not stored:
            raise HTTPException(404, "Không tìm thấy nhóm sự cố")
        # Decided earlier, but no record left in the newest 5,000 rows.
        group = Group(source=source, fingerprint=fingerprint, title="(không còn bản ghi gần đây)", area="")

    learner_ids = sorted(group.learner_ids)
    people = learner_ids[:_LEARNER_LIST_MAX]
    actor_ids = {n.get("actor_id") for n in notes} | {(stored or {}).get("claimed_by")}
    names = await asyncio.to_thread(inbox.user_names, [i for i in set(people) | actor_ids if i])
    thresholds = await _thresholds()
    now = datetime.now(timezone.utc)
    item = _item(
        group, stored, thresholds, now, names,
        snap=snap, window_cutoff=None, web_sha=inbox.normalize_release(web_release),
    )
    return {
        **item,
        "description": _description(group) if group.count else "Nhóm không còn bản ghi trong 5.000 dòng mới nhất.",
        "claimed_at": (stored or {}).get("claimed_at"),
        "resolved_at": (stored or {}).get("resolved_at") if item["status"] in ("resolved", "ignored") else None,
        "learner_list": [{"ref": f"u-{uid}", "name": names.get(uid) or "Học viên"} for uid in people],
        "technical": {**group.technical, "record_ids": group.record_ids[:20]},
        "notes": [{"body": n["body"], "auto": bool(n.get("auto")),
                   "actor_name": names.get(str(n.get("actor_id"))) if n.get("actor_id") else None,
                   "created_at": n.get("created_at")} for n in notes],
    }


def _aware(value: datetime) -> datetime:
    return value if value.tzinfo else value.replace(tzinfo=timezone.utc)


_TRANSITION_RECOVERY: dict[str, tuple[str, str, str]] = {
    "claim": ("in_review", "claimed_by", "claimed_at"),
    "resolve": ("resolved", "resolved_by", "resolved_at"),
    "ignore": ("ignored", "resolved_by", "resolved_at"),
}


def _same_timestamp(after_val, before_val) -> bool:
    if after_val is None or before_val is None:
        return after_val == before_val
    parsed_after = inbox._parse(after_val)
    parsed_before = inbox._parse(before_val)
    if parsed_after is not None and parsed_before is not None:
        return parsed_after == parsed_before
    return str(after_val) == str(before_val)


def _recovered_transition(action: str, actor_id: str, before: Optional[dict], after: Optional[dict]) -> bool:
    spec = _TRANSITION_RECOVERY.get(action)
    if not spec or not after:
        return False
    target_status, actor_col, ts_col = spec
    if after.get("status") != target_status:
        return False
    if str(after.get(actor_col) or "") != str(actor_id):
        return False
    after_ts = after.get(ts_col)
    if not after_ts:
        return False
    return not _same_timestamp(after_ts, (before or {}).get(ts_col))


@router.post("/groups/bulk", response_model=IncidentBulkOut, response_model_exclude_unset=True)
async def bulk_action(body: IncidentBulkIn, authorization: Optional[str] = Header(default=None)):
    admin = await require_admin(authorization)
    sources = sorted({g.source for g in body.groups})
    snap = await asyncio.to_thread(inbox.snapshot, sources)
    keys = [(g.source, g.fingerprint) for g in body.groups]
    try:
        stored = await asyncio.to_thread(inbox.stored_states, keys)
    except Exception as exc:
        logger.exception("incident inbox: incident_groups read failed")
        raise HTTPException(503, {"code": "incident_state_unavailable",
                                  "message": "Chưa tải được trạng thái sự cố. Thử lại sau ít phút."}) from exc
    if snap.sources_failed:
        raise HTTPException(503, {"code": "source_unavailable",
                                  "message": "Chưa tải được nguồn sự cố để kiểm số lần. Thử lại sau ít phút."})

    changed, conflicts, dismiss_failed, reopen_warnings, write_failed = 0, [], [], [], 0
    note = (body.note or "").strip() or None
    seen: set = set()
    for ref in body.groups:
        key = (ref.source, ref.fingerprint)
        if key in seen:
            continue
        seen.add(key)
        group = snap.groups.get(key)
        actual = group.count if group else 0
        row = stored.get(key)
        # Watermark: newest record of this checked snapshot (else the stored one,
        # for a group whose records are gone).
        last_seen = (group.last_at if group else None) or (row or {}).get("last_seen_at")
        if (group is None and row is None) or (body.action in ("resolve", "ignore") and not last_seen):
            conflicts.append({"source": ref.source, "fingerprint": ref.fingerprint, "status": 404,
                              "code": "not_found", "expected_count": ref.expected_count, "actual_count": None})
            continue
        last_at = inbox._parse(group.last_at) if group else None
        newer = bool(ref.expected_last_at and last_at and last_at > _aware(ref.expected_last_at))
        if ref.source in snap.truncated and ref.expected_last_at is not None:
            moved = newer
        else:
            moved = actual != ref.expected_count or newer
        if moved:
            conflicts.append({"source": ref.source, "fingerprint": ref.fingerprint, "status": 409,
                              "code": "count_changed", "expected_count": ref.expected_count,
                              "actual_count": actual,
                              "expected_last_at": ref.expected_last_at.isoformat() if ref.expected_last_at else None,
                              "actual_last_at": group.last_at if group else None})
            continue
        try:
            closed_before = row is None and group is not None and group.all_closed
            if body.action == "reopen" and ref.source == "feedback":
                await asyncio.to_thread(inbox.reopen_feedback_rows, group, row)
            result = await asyncio.to_thread(inbox.transition, ref.source, ref.fingerprint, body.action,
                                             admin["id"], last_seen, note, closed_before)
        except Exception as exc:
            recovered = False
            if body.action in _TRANSITION_RECOVERY and is_uncertain_write_error(exc):
                try:
                    after_map = await asyncio.to_thread(inbox.stored_states, [key])
                    recovered = _recovered_transition(body.action, admin["id"], row, after_map.get(key))
                except Exception:
                    logger.exception("incident inbox: transition read-back failed")
                    recovered = False
            if not recovered:
                logger.exception("incident inbox: transition failed")
                write_failed += 1
                conflicts.append({"source": ref.source, "fingerprint": ref.fingerprint, "status": 503,
                                  "code": "write_failed"})
                continue
            logger.warning("incident inbox: transition outcome recovered via read-back action=%s key=%s",
                           body.action, key)
            result = {"status": _TRANSITION_RECOVERY[body.action][0], "changed": True}
        if body.action == "reopen" and ref.source == "feedback":
            # Mục 1275 (D-1671): second pass after the group reopens, using the
            # pre-transition snapshot (row) whose resolved_at = T was cleared by
            # transition(); retry once, then warn + log instead of staying silent.
            reopen_ok = False
            for attempt in range(2):
                try:
                    await asyncio.to_thread(inbox.reopen_feedback_rows, group, row)
                    reopen_ok = True
                    break
                except Exception:
                    if attempt == 0:
                        logger.warning(
                            "incident inbox: post-transition reopen failed, retrying key=%s", key,
                            exc_info=True,
                        )
                    else:
                        logger.exception(
                            "incident inbox: post-transition reopen failed after retry key=%s", key,
                        )
            if not reopen_ok:
                reopen_warnings.append(
                    "Đã mở lại nhóm nhưng chưa mở lại được hết dòng phản hồi. Hãy kiểm tra trang Phản hồi."
                )
        if body.action in ("resolve", "ignore") and ref.source == "feedback" and group:
            # Also when nothing changed: the group is then already closed this
            # way, and its rows may be open from a failed or older closing.
            try:
                await asyncio.to_thread(inbox.close_feedback_rows, ref.fingerprint,
                                        group.open_record_ids, admin["id"])
            except Exception:
                logger.exception("incident inbox: closing user_feedback rows failed")
                dismiss_failed.append(ref.fingerprint)
        if body.action == "resolve" and ref.source == "errors" and group:
            # Also when nothing changed: the group is then already resolved,
            # and its rows may still be open from a failed or older closing.
            try:
                ids = group.open_record_ids
                if "errors" in snap.truncated:   # rows past the scan window too (CR nit c)
                    ids = await asyncio.to_thread(inbox.open_error_ids, ref.fingerprint, last_seen)
                if ids:
                    await asyncio.to_thread(inbox.dismiss_error_rows, ids, admin["id"])
            except Exception:
                logger.exception("incident inbox: dismissing error_logs rows failed")
                dismiss_failed.append(ref.fingerprint)
        if result.get("changed"):
            changed += 1

    logger.info("incident_group_action action=%s groups=%d changed=%d conflicts=%d dismiss_failed=%d",
                body.action, len(seen), changed, len(conflicts), len(dismiss_failed))
    out = {"changed": changed, "conflicts": conflicts, "dismiss_failed": dismiss_failed}
    if reopen_warnings:
        out["warnings"] = reopen_warnings
    processed_ok = len(seen) - len(conflicts)
    if conflicts and processed_ok == 0:
        status_code = 503 if write_failed and write_failed == len(conflicts) else 409
        return JSONResponse(status_code=status_code, content=IncidentBulkOut(**out).model_dump(exclude_unset=True))
    return out
