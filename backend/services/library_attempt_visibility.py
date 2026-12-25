"""Shared reviewable/scoreable attempt visibility helper for Listening & Reading lists.

Mục 922 · D-1194 (LIST-BEST-WAITS-CONFIDENCE-1):
One canonical gate reused by both ``list_published_listening_tests`` and
``list_reading_tests`` for ``user_best_score``, ``user_score_fields``, and
``user_latest_attempt_id``.

Rules (including all 5 Phản biện conditions):
  1. Reuse ``load_sitting_visibility_by_id`` / ``is_sitting_result_visible`` (913)
     for mock sittings — never re-read ``mock_exam_sittings`` when caller passes
     ``sittings_by_id``.
  2. Read ``web_explanation_objects`` (``is_current = True``) with ``fetch_all``
     and deterministic ``.order("id")`` so 100 tests × 40 questions (4,000 rows)
     never truncate at PostgREST's 1,000-row cap.
  3. If ``web_explanation_objects`` fails to read, treat ALL unsealed tests as
     potentially having web explanations and let policy decide (fail closed only
     where policy requires capture or policy itself cannot be read).
  4. Check policy BEFORE captures: if policy is readable and disabled (or does
     not require post-test capture), the attempt is reviewable even if
     ``mock_post_test_captures`` fails to read. Query ``mock_post_test_captures``
     ONLY for attempts whose resolved policy requires capture.
  5. Return the FULL set of reviewable attempt IDs (not just latest per test)
     so callers evaluate every submitted attempt when computing best score.
"""

from __future__ import annotations

import logging
from typing import Any, Literal

from services.mock_exam_service import (
    is_sitting_result_visible,
    load_sitting_visibility_by_id,
)
from services.supabase_paging import fetch_all

logger = logging.getLogger(__name__)

_BATCH_SIZE = 200


def _clean_id(val: Any) -> str:
    if val is None:
        return ""
    return str(val).strip()


def select_reviewable_attempt_ids(
    submitted_candidates_by_test: dict[str, list[tuple[tuple[float, float, int], dict]]],
    *,
    skill: Literal["listening", "reading"],
    db: Any,
    sittings_by_id: dict[str, dict] | None = None,
) -> set[str]:
    """Return ALL submitted attempt IDs eligible for score/review display."""
    if skill not in ("listening", "reading"):
        raise ValueError(f"unsupported skill: {skill!r}")
    if not submitted_candidates_by_test:
        return set()

    exp_col = "listening_test_id" if skill == "listening" else "reading_test_id"
    cap_col = "listening_attempt_id" if skill == "listening" else "reading_attempt_id"
    test_table = "listening_tests" if skill == "listening" else "reading_tests"

    sitting_ids = sorted({
        sid
        for items in submitted_candidates_by_test.values()
        for _, att in items
        if (sid := _clean_id(att.get("sitting_id")))
    })
    resolved_sittings: dict[str, dict] = dict(sittings_by_id) if sittings_by_id is not None else {}
    if sitting_ids and sittings_by_id is None:
        try:
            resolved_sittings = load_sitting_visibility_by_id(sitting_ids, db=db)
        except Exception as exc:
            logger.warning("[%s] mock_exam_sittings check failed (fail-closed): %s", skill, exc)
            resolved_sittings = {}

    unsealed_by_test: dict[str, list[tuple[tuple[float, float, int], dict]]] = {}
    for tid, items in submitted_candidates_by_test.items():
        valid = []
        for rank, att in items:
            sid = _clean_id(att.get("sitting_id"))
            if sid and not is_sitting_result_visible(resolved_sittings.get(sid)):
                continue
            valid.append((rank, att))
        if valid:
            unsealed_by_test[tid] = valid

    if not unsealed_by_test:
        return set()

    all_unsealed_ids = {
        aid
        for items in unsealed_by_test.values()
        for _, att in items
        if (aid := _clean_id(att.get("id")))
    }

    # 1. Paginated read of current web_explanation_objects (fail closed -> assume all).
    unsealed_test_ids = sorted(unsealed_by_test.keys())
    explanation_test_ids: set[str] = set()
    try:
        for batch_start in range(0, len(unsealed_test_ids), _BATCH_SIZE):
            batch = unsealed_test_ids[batch_start:batch_start + _BATCH_SIZE]

            def _build_exp_query(test_batch: list[str] = batch):
                return (
                    db.table("web_explanation_objects")
                    .select(f"id,{exp_col}")
                    .in_(exp_col, test_batch)
                    .eq("is_current", True)
                    .order("id")
                )

            exp_rows = fetch_all(_build_exp_query, label=f"{skill}_explanation_objects")
            explanation_test_ids.update(
                str(r[exp_col]) for r in exp_rows if r.get(exp_col)
            )
    except Exception as exc:
        logger.warning(
            "[%s] explanation objects lookup unavailable (treating all tests as having explanations): %s",
            skill,
            exc,
        )
        explanation_test_ids = set(unsealed_test_ids)

    if not explanation_test_ids:
        return all_unsealed_ids

    exp_attempts: list[tuple[str, dict]] = [
        (tid, att)
        for tid in sorted(explanation_test_ids)
        for _, att in unsealed_by_test.get(tid, ())
    ]

    # 2. Policy lookups FIRST (mock -> class -> base test fallback).
    mock_exams_by_id: dict[str, dict] = {}
    mock_policy_failed = False
    exp_exam_ids = sorted({
        str(resolved_sittings[sid]["mock_exam_id"])
        for _, att in exp_attempts
        if (sid := _clean_id(att.get("sitting_id")))
        and resolved_sittings.get(sid, {}).get("mock_exam_id")
    })
    if exp_exam_ids:
        try:
            for batch_start in range(0, len(exp_exam_ids), _BATCH_SIZE):
                batch = exp_exam_ids[batch_start:batch_start + _BATCH_SIZE]
                e_rows = (
                    db.table("mock_exams")
                    .select("id,web_explanation_mode,post_test_capture_required")
                    .in_("id", batch)
                    .execute().data
                ) or []
                for r in e_rows:
                    if r.get("id"):
                        mock_exams_by_id[str(r["id"])] = r
        except Exception as exc:
            logger.warning("[%s] mock_exams policy check failed (fail-closed): %s", skill, exc)
            mock_policy_failed = True

    class_policies: dict[str, dict] = {}
    class_policy_failed = False
    exp_item_ids = sorted({
        item_id
        for _, att in exp_attempts
        if not _clean_id(att.get("sitting_id"))
        and (item_id := _clean_id(att.get("class_assignment_item_id")))
    })
    if exp_item_ids:
        try:
            item_rows: list[dict] = []
            for batch_start in range(0, len(exp_item_ids), _BATCH_SIZE):
                batch = exp_item_ids[batch_start:batch_start + _BATCH_SIZE]
                item_rows.extend((
                    db.table("class_assignment_items")
                    .select("id,assignment_id")
                    .in_("id", batch)
                    .execute().data
                ) or [])
            assignment_ids = sorted({
                str(r["assignment_id"]) for r in item_rows if r.get("assignment_id")
            })
            assignments_by_id: dict[str, dict] = {}
            for batch_start in range(0, len(assignment_ids), _BATCH_SIZE):
                batch = assignment_ids[batch_start:batch_start + _BATCH_SIZE]
                a_rows = (
                    db.table("class_assignments")
                    .select("id,content_config")
                    .in_("id", batch)
                    .execute().data
                ) or []
                for r in a_rows:
                    if r.get("id"):
                        assignments_by_id[str(r["id"])] = r
            for item in item_rows:
                assign = assignments_by_id.get(str(item.get("assignment_id") or "")) or {}
                policy = (assign.get("content_config") or {}).get("correction_policy") or {}
                if policy:
                    class_policies[str(item["id"])] = policy
        except Exception as exc:
            logger.warning("[%s] class assignment policy check failed (fail-closed): %s", skill, exc)
            class_policy_failed = True

    need_test_policy_ids = sorted({
        tid
        for tid, att in exp_attempts
        if not _clean_id(att.get("sitting_id"))
        and (
            not (item_id := _clean_id(att.get("class_assignment_item_id")))
            or (not class_policy_failed and not class_policies.get(item_id))
        )
    })
    test_modes: dict[str, str] = {}
    test_types: dict[str, str] = {}
    test_policy_failed = False
    if need_test_policy_ids:
        test_cols = "id,web_explanation_mode,test_type" if skill == "listening" else "id,web_explanation_mode"
        try:
            for batch_start in range(0, len(need_test_policy_ids), _BATCH_SIZE):
                batch = need_test_policy_ids[batch_start:batch_start + _BATCH_SIZE]
                t_rows = (
                    db.table(test_table)
                    .select(test_cols)
                    .in_("id", batch)
                    .execute().data
                ) or []
                for r in t_rows:
                    if r.get("id"):
                        test_modes[str(r["id"])] = str(r.get("web_explanation_mode") or "disabled")
                        if skill == "listening":
                            test_types[str(r["id"])] = str(r.get("test_type") or "")
        except Exception as exc:
            logger.warning("[%s] %s policy check failed (fail-closed): %s", skill, test_table, exc)
            test_policy_failed = True

    # 3. Resolve per-attempt capture requirement (True / False / None=unknown->block).
    requires_capture_ids: list[str] = []
    blocked_ids: set[str] = set()
    for tid, att in exp_attempts:
        aid = _clean_id(att.get("id"))
        if not aid:
            continue
        sid = _clean_id(att.get("sitting_id"))
        if sid:
            if mock_policy_failed:
                blocked_ids.add(aid)
                continue
            exam_id = str(resolved_sittings.get(sid, {}).get("mock_exam_id") or "")
            exam = mock_exams_by_id.get(exam_id) or {}
            mode = exam.get("web_explanation_mode") or "disabled"
            req = bool(exam.get("post_test_capture_required")) and mode != "disabled"
        else:
            item_id = _clean_id(att.get("class_assignment_item_id"))
            if item_id:
                if class_policy_failed:
                    blocked_ids.add(aid)
                    continue
                class_policy = class_policies.get(item_id)
                if class_policy:
                    mode = class_policy.get("web_explanation_mode") or "disabled"
                    req = bool(class_policy.get("post_test_capture_required", True)) and mode != "disabled"
                elif test_policy_failed:
                    blocked_ids.add(aid)
                    continue
                else:
                    req = (
                        (test_modes.get(tid) or "disabled") != "disabled"
                        and not (skill == "listening" and test_types.get(tid) == "practice")
                    )
            elif test_policy_failed:
                blocked_ids.add(aid)
                continue
            else:
                req = (
                    (test_modes.get(tid) or "disabled") != "disabled"
                    and not (skill == "listening" and test_types.get(tid) == "practice")
                )
        if req:
            requires_capture_ids.append(aid)

    # 4. Query mock_post_test_captures ONLY for attempts that require capture.
    if requires_capture_ids:
        unique_req_ids = sorted(set(requires_capture_ids))
        captured_ids: set[str] = set()
        capture_lookup_failed = False
        try:
            for batch_start in range(0, len(unique_req_ids), _BATCH_SIZE):
                batch = unique_req_ids[batch_start:batch_start + _BATCH_SIZE]
                cap_rows = (
                    db.table("mock_post_test_captures")
                    .select(cap_col)
                    .in_(cap_col, batch)
                    .execute().data
                ) or []
                captured_ids.update(
                    str(r[cap_col]) for r in cap_rows if r.get(cap_col)
                )
        except Exception as exc:
            logger.warning("[%s] captures check failed (fail-closed): %s", skill, exc)
            capture_lookup_failed = True
        for aid in unique_req_ids:
            if capture_lookup_failed or aid not in captured_ids:
                blocked_ids.add(aid)

    return all_unsealed_ids - blocked_ids


def latest_reviewable_attempt_id_by_test(
    submitted_candidates_by_test: dict[str, list[tuple[tuple[float, float, int], dict]]],
    reviewable_ids: set[str],
) -> dict[str, str]:
    """Return newest attempt ID per test among ``reviewable_ids``."""
    selected: dict[str, str] = {}
    for tid, items in submitted_candidates_by_test.items():
        for _, att in sorted(items, key=lambda pair: pair[0], reverse=True):
            aid = _clean_id(att.get("id"))
            if aid and aid in reviewable_ids:
                selected[tid] = aid
                break
    return selected
