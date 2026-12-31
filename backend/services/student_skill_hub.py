"""services/student_skill_hub.py — one skill hub payload (LEARNERCORE-0063 T25).

    GET /api/student/skill-hub?skill=speaking|writing|listening|reading
        -> get_skill_hub_concurrent(...)

Read-only. Homework suggestions read the learner’s submission state without
repairing the class ledger. Every query filters by the caller.
Each part runs in its own worker thread on its own service-role client; a part
that raises lands in `degraded` with its empty default (FR-118). A source that
does not exist yet returns empty and is not degraded.

Join points (one function each, FR-111..117 and plan "Hub kỹ năng"):
  _credits_for     G04 charge_plan + fn_credit_balance (Speaking, Writing only);
                   None until G04-T03 (#2485) is merged
  _resume_for      T13 resume sources for this skill + the Writing draft
  _suggestions_for course lesson (COURSELESSON-0064, not yet), assigned (T13),
                   error book (GOI-12, not yet), least practised (30 days)
  _catalog_for     the reads the skill's list page uses
  _history_for     TEMPORARY own read of submitted attempts. Replace with the
                   T16 `results` source once T16 has a PR (coordinator, 23/11).
  _starter_for     the owner's starter paper (T25s, FR-126,
                   services/learner_starters), re-checked as open now
  _access_for      {blocked: False} until G04 has a per-skill rule (FR-117)
"""

from __future__ import annotations

import asyncio
import contextvars
import logging
import math
from collections import Counter
from datetime import datetime, timedelta, timezone
from time import perf_counter
from typing import Any, Callable, Dict, List, Optional, Tuple
from urllib.parse import urlencode

from services import student_today as today
from services.cambridge_access_gate import is_cambridge_paper, learner_cambridge_cohort_status
from services.listening_blackeye import is_blackeye
from services.speaking_topic_label import topic_label

logger = logging.getLogger(__name__)

SKILLS = ("speaking", "writing", "listening", "reading")
RESUME_LIMIT = 3
SUGGESTION_LIMIT = 3
HISTORY_LIMIT = 5
LEAST_PRACTISED_WINDOW = timedelta(days=30)
LEAST_PRACTISED_MIN_ATTEMPTS = 3
_PAGE = 1000

# The legacy page stays reachable behind ?view=all while the flag shows the hub
# (Speaking and Writing have no separate list or history page).
SPEAKING_ALL = "/speaking?view=all"
WRITING_ALL = "/writing/dashboard?view=all"
WRITING_BANK = "/writing/dashboard?view=all&tab=prompt-bank"

CATALOG_HREF = {
    "speaking": SPEAKING_ALL,
    "writing": WRITING_BANK,
    "listening": "/listening/tests",
    "reading": "/reading/test",
}
HISTORY_HREF = {
    # `tab` opens the history screen of the new interface; a page without that
    # screen ignores it and scrolls to its own #history section.
    "speaking": "/speaking?tab=history#history",
    "writing": WRITING_ALL,
    "listening": "/listening/analytics",
    "reading": "/reading/test",
}
_GRADING_FEATURE = {"speaking": "speaking_grading", "writing": "writing_grading"}
from services.learner_starters import TEST_TYPE_LABELS as _TEST_TYPE_LABEL
_TEST_TYPE_HREF = {
    "listening": {"full": "/listening/tests", "mini": "/listening/mini-test"},
    "reading": {"full": "/reading/test", "mini": "/reading/mini-test"},
}
# Listening areas that are not test papers (LEARNER-V2-LOST-ENTRIES-1): a way
# in only. They carry no paper count, and attempts are not grouped by them, so
# they are never the "least practised" suggestion either.
_LISTENING_AREAS = (
    ("lessons", "Luyện nghe theo bài học", "/listening/general"),
    ("ielts", "IELTS theo dạng và chương trình 80 ngày", "/listening/ielts"),
    ("browse", "Kho bài nghe và chép chính tả", "/listening/browse"),
)


def _paged(build: Callable[[], Any]) -> List[Dict[str, Any]]:
    """PostgREST caps a response at 1000 rows: read on until a short page."""
    rows: List[Dict[str, Any]] = []
    start = 0
    while True:
        batch = build().range(start, start + _PAGE - 1).execute().data or []
        rows.extend(batch)
        if len(batch) < _PAGE:
            return rows
        start += _PAGE


def _count(query) -> int:
    return int(getattr(query.limit(1).execute(), "count", None) or 0)


# ── credits (FR-111, FR-116) ──────────────────────────────────────────────────


_G04_MODULES = frozenset({"services.credits", "routers.me_access"})


def _credits_for(user_id: str, skill: str) -> Tuple[Optional[Dict[str, Any]], bool]:
    """(credits, degraded). Listening and Reading never spend credits → None."""
    feature = _GRADING_FEATURE.get(skill)
    if feature is None:
        return None, False
    try:
        from routers.me_access import fetch_credit_balance
        from services.credits import (
            CreditUnavailable,
            charge_plan,
            fetch_product_features,
            skill_balance,
        )
    except ModuleNotFoundError as exc:
        # G04-T03 (#2485) not merged yet: no source, so no line and no
        # `degraded` (FR-118: a source that does not exist yet is empty).
        # Only those two modules missing counts; any other import failure
        # (a real bug inside them, a missing name) degrades the part.
        if exc.name in _G04_MODULES:
            return None, False
        raise

    balance = fetch_credit_balance(user_id)  # raises → degraded, no line
    total = int(balance.get("total") or 0)
    raw_items = balance.get("items")
    items = raw_items if isinstance(raw_items, list) else []
    # Raises → degraded, no line (never falls back to unfiltered total, D-311).
    features_by_product = fetch_product_features(
        b.get("product_id") for b in items if isinstance(b, dict)
    )
    skill_total = skill_balance(items, features_by_product, skill, datetime.now(timezone.utc))
    try:
        metering = "metered" if charge_plan(user_id, feature).metered else "not_metered"
    except CreditUnavailable as exc:
        logger.warning("[skill-hub] charge_plan unavailable user=%s skill=%s: %s", user_id, skill, exc)
        return {"total": total, "skill_total": skill_total, "metering": "unknown"}, True
    return {"total": total, "skill_total": skill_total, "metering": metering}, False


# ── resume (FR-112) ───────────────────────────────────────────────────────────

_RESUME_KINDS = {"speaking": ("speaking",), "listening": ("listening", "dictation"),
                 "reading": ("reading",), "writing": ()}


def _resume_for(sb, user_id: str, skill: str, now: datetime) -> List[Dict[str, Any]]:
    from services.class_archive_service import resume_class_item_state
    from services.reading_deadline import keep_published_attempts, submit_deadline_passed

    kinds = _RESUME_KINDS[skill]
    raw_by_kind: List[Tuple[str, List[Dict[str, Any]]]] = []
    all_class_items: List[str] = []
    for kind, table, extra in today._RESUME_SOURCES:
        if kind not in kinds:
            continue
        q = (
            sb.table(table)
            .select(f"id, status, started_at, resume_expires_at, {extra}")
            .eq("user_id", user_id)
            .eq("status", "in_progress")
            .gt("resume_expires_at", today._iso(now))
        )
        if table in today._RESUME_HAS_SITTING_ID:
            q = q.is_("sitting_id", "null")
        # Fetch extra candidates before dropping expired/unpublished attempts (#433, 710)
        # or collapsing multi-part Full Test Speaking attempts (mục 843).
        fetch_limit = RESUME_LIMIT * 3
        rows = (
            q.order("started_at", desc=True)
            .limit(fetch_limit)
            .execute()
        ).data or []
        raw_by_kind.append((kind, rows))
        all_class_items.extend(
            str(r["class_assignment_item_id"])
            for r in rows
            if r.get("class_assignment_item_id")
        )

    archived_items, class_due_by_item, refused_items = resume_class_item_state(sb, all_class_items, now=now)

    items: List[Tuple[datetime, Dict[str, Any]]] = []
    for kind, rows in raw_by_kind:
        if archived_items:
            rows = [
                r for r in rows
                if str(r.get("class_assignment_item_id") or "") not in archived_items
            ]
        if kind == "speaking":
            # Mục 927 · D-1546: class Speaking past acceptance locks
            # recording, also when the item was already handed in. Drop it.
            rows = [
                r for r in rows
                if str(r.get("class_assignment_item_id") or "") not in refused_items
            ]
            for title, r in today._group_speaking_resume_rows(sb, user_id, rows, now):
                class_item_id = str(r.get("class_assignment_item_id") or "")
                if class_item_id in refused_items:
                    continue
                items.append(_resume_row(
                    kind, title, r,
                    today._launch("speaking", session_id=str(r["id"])),
                    class_due=class_due_by_item.get(class_item_id) if class_item_id else None,
                ))
            continue
        test_ids = sorted({str(r["test_id"]) for r in rows if r.get("test_id")})
        tests_by_id = today._load_resume_tests(sb, kind, test_ids)
        rows = keep_published_attempts(rows, tests_by_id)
        if kind == "reading":
            rows = [
                r for r in rows
                if not submit_deadline_passed(
                    r, tests_by_id.get(str(r.get("test_id") or "")) or {}, now=now,
                )
            ]
        titles = {tid: t.get("title") or "" for tid, t in tests_by_id.items()}
        form_ids = (
            frozenset(tid for tid, t in tests_by_id.items() if t.get("programme_id") in today._FORM_PROGRAMMES)
            if kind == "listening" else frozenset()
        )
        codes = (
            {tid: str(t["test_id"]) for tid, t in tests_by_id.items() if t.get("test_id")}
            if kind == "reading" else {}
        )
        for r in rows:
            test_id = str(r.get("test_id") or "")
            if not test_id:
                continue
            class_item_id = str(r.get("class_assignment_item_id") or "")
            class_due = class_due_by_item.get(class_item_id) if class_item_id else None
            # Mục 927 · D-1200: class dictation past its deadline is a dead end,
            # also when the listening part was already handed in. Drop it.
            if kind == "dictation" and class_item_id in refused_items:
                continue
            title = titles.get(test_id) or {"reading": "Bài Reading", "listening": "Bài Listening",
                                            "dictation": "Chép chính tả"}[kind]
            scope = {"class_item": class_item_id} if class_item_id else {}
            if kind == "reading":
                code = codes.get(test_id)
                if not code:
                    continue  # no live paper to resume into: never a 404 link
                href = today._launch("reading_exam", test_id=code, **scope)
            elif kind == "listening":
                href = today._listening_resume_href(r, test_id, scope, form_ids)
            else:
                query = {"test_id": test_id}
                if r.get("section_num"):
                    query["section"] = str(r["section_num"])
                href = today._launch("listening_dictation", **query, **scope)
                # The hub card shows only the title, so say it is dictation
                # (D-433). Today V2 prints the kind label itself; its title
                # stays the plain test name (student_today.py).
                label = "Chép chính tả"
                if r.get("section_num"):
                    label = f"{label} Section {r['section_num']}"
                name = titles.get(test_id)
                title = f"{label} · {name}" if name else label
            items.append(_resume_row(kind, title, r, href, class_due=class_due))
    if skill == "writing":
        draft = today._writing_draft(sb, user_id)
        if draft:
            items.append(draft)
    epoch = datetime.min.replace(tzinfo=timezone.utc)
    items.sort(key=lambda pair: pair[0] or epoch, reverse=True)
    return [item for _ts, item in items[:RESUME_LIMIT]]


def _resume_row(
    kind: str,
    title: str,
    row: Dict[str, Any],
    href: str,
    *,
    class_due: Optional[Dict[str, Any]] = None,
):
    started = today._parse_ts(row.get("started_at"))
    item: Dict[str, Any] = {"kind": kind, "title": title, "state": "in_progress", "href": href,
                            "updated_at": today._iso(started) if started else None}
    if class_due:
        item["class_due_at"] = class_due["class_due_at"]
        item["class_closed"] = class_due["class_closed"]
    return started, item


# ── submitted attempts (catalog `done`, least practised, history) ─────────────


def _speaking_group(row: Dict[str, Any]) -> Optional[str]:
    if row.get("mode") == "test_full":
        return "full_test"
    part = row.get("part")
    return f"part{part}" if part in (1, 2, 3) else None


def _attempts_for(sb, user_id: str, skill: str) -> List[Dict[str, Any]]:
    """Every self-practice submission of the skill (mock sittings belong to
    Thi thử), each as {group, at, key}. `key` names the paper for `done`."""
    out: List[Dict[str, Any]] = []
    if skill == "speaking":
        rows = _paged(lambda: (
            sb.table("sessions").select("id, part, mode, topic, full_test_attempt_id, completed_at")
            .eq("user_id", user_id).eq("status", "completed").is_("sitting_id", "null")
            .order("completed_at").order("id")))
        full_tests: Dict[str, Dict[str, Any]] = {}
        for r in rows:
            group = _speaking_group(r)
            if not group:
                continue
            at = today._parse_ts(r.get("completed_at"))
            ft_id = r.get("full_test_attempt_id") if group == "full_test" else None
            if ft_id:
                key = str(ft_id)
                prev = full_tests.get(key)
                if prev is None:
                    entry = {"group": group, "at": at, "key": key}
                    full_tests[key] = entry
                    out.append(entry)
                elif at is not None and (prev["at"] is None or at > prev["at"]):
                    prev["at"] = at
            else:
                key = (None if group == "full_test" else r.get("topic")) or r["id"]
                out.append({"group": group, "at": at, "key": str(key)})
        return out
    if skill == "writing":
        student_ids = today._student_ids(sb, user_id)
        if not student_ids:
            return out
        from services.writing_self_practice import (
            apply_committed_essay_filter,
            filter_committed_essays,
            run_committed_essay_filtered,
        )

        rows = filter_committed_essays(
            run_committed_essay_filtered(
                lambda extra, flt: _paged(
                    lambda: (
                        apply_committed_essay_filter(
                            sb.table("writing_essays").select(f"id, task_type, created_at{extra}")
                            .in_("student_id", student_ids).is_("deleted_at", "null").is_("sitting_id", "null"),
                            flt,
                        )
                        .order("created_at").order("id")
                    )
                )
            )
        )
        for r in rows:
            group = "task2" if r.get("task_type") == "task2" else "task1"
            out.append({"group": group, "at": today._parse_ts(r.get("created_at")), "key": str(r["id"])})
        return out
    table = f"{skill}_test_attempts"
    rows = _paged(lambda: (
        sb.table(table).select("id, test_id, submitted_at")
        .eq("user_id", user_id).eq("status", "submitted").is_("sitting_id", "null")
        .order("submitted_at").order("id")))
    types = _test_types(sb, skill, {str(r["test_id"]) for r in rows if r.get("test_id")})
    for r in rows:
        group = types.get(str(r.get("test_id") or ""))
        if group:
            out.append({"group": group, "at": today._parse_ts(r.get("submitted_at")),
                        "key": str(r["test_id"])})
    return out


def _test_types(sb, skill: str, ids) -> Dict[str, str]:
    ids = sorted(ids)
    found: Dict[str, str] = {}
    for start in range(0, len(ids), 200):
        rows = (sb.table(f"{skill}_tests").select("id, test_type")
                .in_("id", ids[start:start + 200]).execute()).data or []
        found.update({str(r["id"]): r.get("test_type") for r in rows if r.get("test_type")})
    return found


# ── catalog (FR-114) ──────────────────────────────────────────────────────────


def _catalog_groups(sb, skill: str, user_id: str | None = None) -> List[Dict[str, Any]]:
    """Group, label, paper count and href, read with the list page's filters.

    `keys` (internal, never sent) is the set of papers the group counts, in the
    same terms as the attempts' `key`, so `done` only counts papers that are in
    the group (FR-114): never "3 đề · đã làm 5". `keys=None` means the group
    has no paper list (Speaking full test) or attempts cannot be matched to a
    paper (Writing: an essay has no prompt id), so `done` follows that.
    """
    if skill == "speaking":
        def topics(part: int) -> set:
            return {str(r["title"]) for r in _paged(lambda: (
                sb.table("topics").select("id, title").eq("is_active", True).eq("part", part)
                .order("id"))) if r.get("title")}
        groups = []
        for p in (1, 2, 3):
            keys = topics(p)
            groups.append({"group": f"part{p}", "label": f"Part {p}", "count": len(keys),
                           "href": f"{SPEAKING_ALL}&tab=partbpart&part={p}", "keys": keys})
        groups.append({"group": "full_test", "label": "Thi thử Speaking 3 Part (AI chấm)",
                       "count": None, "href": "/full-test", "keys": None})
        return groups
    if skill == "writing":
        from config import settings
        if not settings.WRITING_PROMPT_BANK_ENABLED:
            return []

        def prompts(task_types: List[str]) -> int:
            return _count(sb.table("writing_prompts").select("id", count="exact")
                          .eq("is_active", True).eq("exam_only", False).in_("task_type", task_types))
        # An essay carries no prompt id, so it cannot be matched to a paper:
        # `done` stays null rather than counting essays as papers (FR-114).
        return [
            {"group": "task1", "label": "Task 1", "count": prompts(["task1_academic", "task1_general"]),
             "href": WRITING_BANK + "&task=task1", "keys": None, "no_done": True},
            {"group": "task2", "label": "Task 2", "count": prompts(["task2"]),
             "href": WRITING_BANK + "&task=task2", "keys": None, "no_done": True},
        ]
    groups = []
    cam_cohort_checked: Optional[bool] = None
    for test_type in ("full", "mini"):
        if skill == "listening":
            from routers.listening.student_fulltest import _AUDIO_READY_OR

            def build(test_type=test_type):
                return (sb.table("listening_public_practice_catalog").select("id, test_id, metadata")
                        .eq("status", "published").eq("is_public", True).or_(_AUDIO_READY_OR)
                        .eq("scoring_policy", "diagnostic").eq("test_type", test_type).order("id"))
        else:
            def build(test_type=test_type):
                return (sb.table("reading_public_practice_catalog").select("id, test_id, metadata")
                        .eq("status", "published").eq("is_public", True).eq("test_type", test_type)
                        .order("id"))
        rows = _paged(build)
        if any(is_cambridge_paper(r) for r in rows):
            if cam_cohort_checked is None:
                cam_cohort_checked = learner_cambridge_cohort_status(sb, user_id) == "active"
            if not cam_cohort_checked:
                rows = [r for r in rows if not is_cambridge_paper(r)]
        keys = {str(r["id"]) for r in rows}
        groups.append({"group": test_type, "label": _TEST_TYPE_LABEL[test_type], "count": len(keys),
                       "href": _TEST_TYPE_HREF[skill][test_type], "keys": keys})
    if skill == "listening":
        groups.extend({"group": group, "label": label, "count": None, "href": href,
                       "keys": None, "no_done": True, "no_suggest": True}
                      for group, label, href in _LISTENING_AREAS)
    return groups


_INTERNAL_GROUP_KEYS = ("keys", "no_done", "no_suggest")


def public_group(group: Dict[str, Any]) -> Dict[str, Any]:
    return {k: v for k, v in group.items() if k not in _INTERNAL_GROUP_KEYS}


def build_catalog(groups: List[Dict[str, Any]], attempts: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """`done` = distinct papers of the group the learner submitted (FR-114),
    only papers the group counts, so `done <= count` always holds."""
    has_attempts = bool(attempts)
    done: Dict[str, set] = {}
    for a in attempts:
        done.setdefault(a["group"], set()).add(a["key"])
    out = []
    for g in groups:
        papers = done.get(g["group"], set())
        if g.get("keys") is not None:
            papers = papers & g["keys"]
        value = None if (not has_attempts or g.get("no_done")) else len(papers)
        out.append({**public_group(g), "done": value})
    return out


# ── suggestions (FR-113) ──────────────────────────────────────────────────────


def _course_lesson_for(user_id: str, skill: str) -> Optional[Dict[str, Any]]:  # COURSELESSON-0064
    return None


def _error_review(repeat: Any) -> Optional[Dict[str, Any]]:
    """The learner's top repeated grammar error, as Today's "Lỗi đang lặp lại"
    counts it (``today._safe_repeat_error``), so the two pages never disagree."""
    if not isinstance(repeat, dict) or not repeat.get("review_href"):
        return None
    return {"kind": "error_review", "title": f"Ôn lại: {repeat['label']}",
            "why": f"Gặp ở {repeat['count']} trên {repeat['of']} bài gần đây",
            "href": repeat["review_href"]}


def _assigned_suggestions(rows: List[Dict[str, Any]], skill: str, now: datetime) -> List[Dict[str, Any]]:
    """Class work of this skill the learner can still hand in (D-456).

    Uses the rule Today reads (``student_assigned.classify_overdue``): an
    overdue row the server no longer takes (``closed``) is not suggested, so
    "Mở" never leads to a task that refuses the hand-in. Order: overdue but
    recent (``open``), then not yet due, then overdue more than
    OVERDUE_OLD_DAYS (``old``), so an old row never takes one of the
    SUGGESTION_LIMIT places from current work.
    """
    from services.student_assigned import classify_overdue  # local: it imports student_today

    far = datetime.max.replace(tzinfo=timezone.utc)
    rank = {"open": 0, None: 1, "old": 2}
    ranked = []
    for r in rows:
        assignment = r.get("assignment") or {}
        if r.get("submitted_at") or assignment.get("skill") != skill:
            continue
        overdue = classify_overdue(r, now)
        if overdue == "closed":
            continue
        due = today._parse_ts(assignment.get("due_at"))
        ranked.append(((rank[overdue], due or far, str(r.get("item_id") or "")), r, overdue, due))

    out = []
    for _key, r, overdue, due in sorted(ranked, key=lambda x: x[0]):
        assignment = r.get("assignment") or {}
        if overdue is not None:
            why = "Bài lớp giao, đã quá hạn"
        elif due is not None:
            due_vn = due.astimezone(today.VN_TZ)
            fmt = "%H:%M, %d/%m/%Y" if due_vn.year != now.astimezone(today.VN_TZ).year else "%H:%M, %d/%m"
            why = f"Bài lớp giao, hạn {due_vn.strftime(fmt)}"
        else:
            why = "Bài lớp giao, chưa nộp"
        # Only a Writing give (`_writing_give_row`: assignment.id == item_id)
        # opens in the Writing room; a writing row from the class ledger has no
        # writing_assignments id to open, so it goes to the class page.
        item_id = r.get("item_id")
        if skill == "writing" and item_id and str(assignment.get("id") or "") == str(item_id):
            href = f"/writing/dashboard?{urlencode({'view': 'all', 'assignment_id': str(item_id)})}"
        else:
            href = "/my-class"
        out.append({"kind": "assigned", "title": assignment.get("title") or "Bài được giao",
                    "why": why, "href": href})
    return out


def _least_practised(groups: List[Dict[str, Any]], attempts: List[Dict[str, Any]],
                     now: datetime) -> Optional[Dict[str, Any]]:
    since = now - LEAST_PRACTISED_WINDOW
    recent = [a for a in attempts if a["at"] is not None and a["at"] >= since]
    if len(recent) < LEAST_PRACTISED_MIN_ATTEMPTS:
        return None
    counts = Counter(a["group"] for a in recent)
    open_groups = [g for g in groups
                   if not g.get("no_suggest") and (g.get("count") is None or g["count"] > 0)]
    if not open_groups:
        return None
    pick = min(open_groups, key=lambda g: counts.get(g["group"], 0))  # ties keep catalog order
    n = counts.get(pick["group"], 0)
    why = (f"Dạng bạn làm ít nhất trong 30 ngày qua ({n} lượt)" if n
           else "Dạng bạn chưa làm trong 30 ngày qua")
    return {"kind": "least_practised", "title": pick["label"], "why": why, "href": pick["href"]}


def build_suggestions(*, course_lesson, assigned: List[Dict[str, Any]], error_review,
                      least_practised) -> List[Dict[str, Any]]:
    ordered = [s for s in ([course_lesson] + assigned + [error_review, least_practised]) if s]
    return ordered[:SUGGESTION_LIMIT]


# ── history (FR-115) — TEMPORARY until T16 `results` ──────────────────────────


def _result(band=None, correct=None, total=None, pending=False, state=None) -> Dict[str, Any]:
    return {"band": band, "correct": correct, "total": total, "pending": pending, "state": state}


def _speaking_history(sb, user_id: str) -> List[Dict[str, Any]]:
    """One row per submission: the three sessions of a full test are one entry
    with the combined band (same rule as `GET /sessions/{id}/full-test-summary`:
    all parts completed with a band, mean rounded to 0.5), linked to its Part 1
    result page."""
    from routers.sessions import _round_band  # local: the router module is heavy

    cols = "id, part, mode, topic, status, completed_at, overall_band, full_test_attempt_id"
    rows = (sb.table("sessions").select(cols)
            .eq("user_id", user_id).eq("status", "completed").is_("sitting_id", "null")
            .order("completed_at", desc=True).limit(HISTORY_LIMIT * 3).execute()).data or []
    attempt_ids = sorted({str(r["full_test_attempt_id"]) for r in rows
                          if _speaking_group(r) == "full_test" and r.get("full_test_attempt_id")})
    parts_by_attempt: Dict[str, List[Dict[str, Any]]] = {}
    if attempt_ids:
        for r in (sb.table("sessions").select(cols).eq("user_id", user_id)
                  .in_("full_test_attempt_id", attempt_ids).execute()).data or []:
            parts_by_attempt.setdefault(str(r["full_test_attempt_id"]), []).append(r)
    out: List[Dict[str, Any]] = []
    seen: set = set()
    for r in rows:
        if len(out) >= HISTORY_LIMIT:
            break
        group = _speaking_group(r)
        band = r.get("overall_band")
        if group == "full_test" and r.get("full_test_attempt_id"):
            attempt = str(r["full_test_attempt_id"])
            if attempt in seen:
                continue
            seen.add(attempt)
            parts = parts_by_attempt.get(attempt) or [r]
            if len(parts) == 1:
                # Migration 200 gave every older Part its own attempt id: the
                # chain can never be completed, so the Part is its own result.
                out.append({
                    "submitted_at": r.get("completed_at"),
                    "title": f"Speaking Full Test Part {r.get('part')}",
                    "kind": "Full test", "source": "ai_instant",
                    "result": _result(band=float(band) if band is not None else None),
                    "href": f"/result?{urlencode({'id': str(r['id'])})}",
                })
                continue
            part1 = next((p for p in parts if p.get("part") == 1), None)
            ready = (len(parts) == 3 and all(p.get("status") == "completed"
                                              and p.get("overall_band") is not None for p in parts))
            failed = any(p.get("status") == "analysis_failed" for p in parts)
            result = (_result(band=_round_band(sum(float(p["overall_band"]) for p in parts) / 3))
                      if ready else _result(pending=not failed))
            out.append({
                "submitted_at": max((p.get("completed_at") or "" for p in parts), default=None) or None,
                "title": "Speaking Full Test", "kind": "Full test", "source": "ai_instant",
                "result": result,
                "href": (f"/full-test-result?{urlencode({'session_id': str(part1['id'])})}"
                         if part1 else None),
            })
            continue
        kind = "Full test" if group == "full_test" else (f"Part {r['part']}" if r.get("part") else "Speaking")
        out.append({
            "submitted_at": r.get("completed_at"),
            "title": topic_label(r.get("topic")) or f"Speaking {kind}",
            "kind": kind, "source": "ai_instant",
            "result": _result(band=float(band) if band is not None else None),
            "href": f"/result?{urlencode({'id': str(r['id'])})}",
        })
    return out


def _accuracy_pct(value: Any) -> int:
    """Same float arithmetic as the report page's ``percentage()`` (``Math.round``)."""
    try:
        pct = float(value or 0) * 100
    except (TypeError, ValueError):
        return 0
    return math.floor(pct + 0.5) if math.isfinite(pct) else 0


def _dictation_history(sb, user_id: str) -> List[Dict[str, Any]]:
    """Recent submitted dictation sessions for the Listening hub (Mục 1023 · D-1325).

    Reads 3x HISTORY_LIMIT so skipped deleted/Black Eye/malformed rows leave the
    list full. Never selects or returns source sentences, typed text or `results`.
    """
    rows = (
        sb.table("dictation_sessions")
        .select("id, test_id, section_num, accuracy, total_sentences, completed_at, class_assignment_item_id")
        .eq("user_id", user_id)
        .order("completed_at", desc=True)
        .limit(HISTORY_LIMIT * 3)
        .execute()
    ).data or []
    test_ids = sorted({str(r["test_id"]) for r in rows if r.get("test_id")})
    tests: Dict[str, Dict[str, Any]] = {}
    if test_ids:
        tests = {
            str(t["id"]): t
            for t in (
                sb.table("listening_tests")
                .select("id, title, programme_id, metadata")
                .in_("id", test_ids)
                .execute()
            ).data or []
        }
    out: List[Dict[str, Any]] = []
    for r in rows:
        if len(out) >= HISTORY_LIMIT:
            break
        # Deleted tests set test_id=NULL (even if recreated with the same external code); skip.
        test = tests.get(str(r.get("test_id") or ""))
        if not test:
            continue
        try:
            if is_blackeye(test):
                continue
        except Exception:
            logger.warning("[skill-hub] skipping dictation row with unreadable test metadata")
            continue
        name = (test.get("title") or "").strip() or "Bài nghe"
        section_num = r.get("section_num")
        title = f"{name} · Section {section_num}" if section_num else name
        total_sentences = int(r.get("total_sentences") or 0)
        kind = (
            f"Chép chính tả · chính xác {_accuracy_pct(r.get('accuracy'))}%"
            if total_sentences > 0
            else "Chép chính tả"
        )
        params = {"test_id": str(r["test_id"]), "session_id": str(r["id"])}
        if r.get("class_assignment_item_id"):
            params["class_item"] = str(r["class_assignment_item_id"])
        out.append({
            "submitted_at": r.get("completed_at"),
            "title": title,
            "kind": kind,
            "source": "auto",
            "result": _result(),
            "href": f"/listening/dictation/session?{urlencode(params)}",
        })
    return out


def _history_for(sb, user_id: str, skill: str) -> List[Dict[str, Any]]:
    if skill == "speaking":
        return _speaking_history(sb, user_id)
    if skill == "writing":
        student_ids = today._student_ids(sb, user_id)
        if not student_ids:
            return []
        from services.writing_self_practice import (
            apply_committed_essay_filter,
            filter_committed_essays,
            run_committed_essay_filtered,
        )

        # "*" so the history still reads before migration 384 adds review_mode
        # on a database (absent column = the review flow, like NULL).
        raw_rows = (
            run_committed_essay_filtered(
                lambda _extra, flt: (
                    apply_committed_essay_filter(
                        sb.table("writing_essays").select("*")
                        .in_("student_id", student_ids).is_("deleted_at", "null").is_("sitting_id", "null"),
                        flt,
                    )
                    .order("created_at", desc=True).limit(HISTORY_LIMIT).execute()
                )
            ).data
            or []
        )
        rows = filter_committed_essays(raw_rows)[:HISTORY_LIMIT]
        # Fail-closed (#526): writing_essays already selects "*"; only explicit
        # hide_subbands=False exposes band in history.
        delivered = [
            str(r["id"])
            for r in rows
            if r.get("status") == "delivered" and r.get("hide_subbands") is False
        ]
        bands: Dict[str, float] = {}
        if delivered:
            for fb in (sb.table("writing_feedback_current").select("essay_id, overall_band_score")
                       .in_("essay_id", delivered).execute()).data or []:
                if fb.get("overall_band_score") is not None:
                    bands[str(fb["essay_id"])] = float(fb["overall_band_score"])
        out = []
        for r in rows:
            essay_id = str(r["id"])
            label = today._TASK_LABELS.get(r.get("task_type"), "Writing")
            is_delivered = r.get("status") == "delivered"
            if r.get("is_flagged"):
                result = _result(state="not_graded")
            elif is_delivered:
                result = _result(band=bands.get(essay_id))
            elif r.get("status") == "failed":
                result = _result(state="failed")
            else:
                result = _result(pending=True)
            out.append({
                "submitted_at": r.get("created_at"), "title": label,
                "kind": label.replace("Writing ", ""),
                # NULL review_mode is the existing class/admin-review flow (mig 384).
                "source": "ai_instant" if r.get("review_mode") == "ai_instant" else "teacher_review",
                "result": result,
                "href": f"/writing/result?{urlencode({'essay_id': essay_id})}" if is_delivered else None,
            })
        return out
    from services.listening_test_grader import scored_question_count
    from services.library_attempt_visibility import select_reviewable_attempt_ids

    attempt_cols = "id, test_id, class_assignment_item_id, score, band_estimate, grading_details, submitted_at" + (
        ", scoring_policy" if skill == "listening" else ""
    )
    rows = (sb.table(f"{skill}_test_attempts")
            .select(attempt_cols)
            .eq("user_id", user_id).eq("status", "submitted").is_("sitting_id", "null")
            .order("submitted_at", desc=True).limit(HISTORY_LIMIT).execute()).data or []
    test_ids = sorted({str(r["test_id"]) for r in rows if r.get("test_id")})
    tests: Dict[str, Dict[str, Any]] = {}
    if test_ids:
        test_cols = "id, title, test_type" + (", programme_id" if skill == "listening" else "")
        tests = {str(t["id"]): t for t in (sb.table(f"{skill}_tests").select(test_cols)
                                           .in_("id", test_ids).execute()).data or []}
    candidates_by_test: Dict[str, List[Any]] = {}
    for idx, r in enumerate(rows):
        tid = str(r.get("test_id") or "").strip()
        if not tid:
            continue
        candidates_by_test.setdefault(tid, []).append(((0.0, 0.0, idx), r))
    # Query above already filters sitting_id IS NULL, so no mock sitting rows need loading.
    reviewable_ids = select_reviewable_attempt_ids(
        candidates_by_test,
        skill=skill,
        db=sb,
        sittings_by_id={},
    )
    out = []
    for r in rows:
        tid = str(r.get("test_id") or "").strip()
        aid = str(r.get("id") or "").strip()
        test = tests.get(tid) or {}
        test_type = test.get("test_type")
        is_programme = skill == "listening" and today.is_standalone_programme_attempt(r, test)
        if is_programme:
            result = _result()
            kind = "Tự đối chiếu"
            href = today.listening_result_href(r, test, test_type)
        else:
            total = scored_question_count(r.get("grading_details") or []) or None
            score = r.get("score")
            result = _result()
            can_show_score = (not tid) or (aid in reviewable_ids)
            if can_show_score:
                diagnostic = skill != "listening" or (r.get("scoring_policy") or "diagnostic") == "diagnostic"
                if (test_type == "full" and total == 40 and diagnostic
                        and r.get("band_estimate") is not None):
                    result = _result(band=float(r["band_estimate"]))
                elif total and score is not None:
                    result = _result(correct=int(score), total=int(total))
            kind = _TEST_TYPE_LABEL.get(test_type, "Bài luyện")
            href = (
                today.listening_result_href(r, test, test_type)
                if skill == "listening"
                else today.review_href(skill, r["id"], test_type)
            )
        out.append({
            "submitted_at": r.get("submitted_at"),
            "title": test.get("title") or f"Bài {skill.capitalize()}",
            "kind": kind, "source": "auto",
            "result": result,
            "href": href,
        })
    if skill == "listening":
        epoch = datetime.min.replace(tzinfo=timezone.utc)
        out = out + _dictation_history(sb, user_id)
        out.sort(key=lambda item: today._parse_ts(item.get("submitted_at")) or epoch, reverse=True)
        out = out[:HISTORY_LIMIT]
    return out


# ── starter, access ──────────────────────────────────────────────────────────


async def _starter_values() -> Dict[str, Any]:
    from services import learner_starters
    return await learner_starters.get()


def _starter_for(db, skill: str, values: Dict[str, Any]) -> Optional[Dict[str, Any]]:  # T25s, FR-126
    """The starter block, or None when unset or the paper is no longer open."""
    from services import learner_starters
    return learner_starters.starter_for(db, skill, values)


async def _starter_part(make_sb: Callable[[], Any], skill: str) -> Optional[Dict[str, Any]]:
    values = await _starter_values()
    return await asyncio.to_thread(_starter_for, make_sb(), skill, values)


def _access_for(user_id: str, skill: str) -> Dict[str, Any]:  # G04 per-skill rule, FR-117
    return {"blocked": False}


# ── assembly ─────────────────────────────────────────────────────────────────


async def get_skill_hub_concurrent(
    make_sb: Callable[[], Any], user_id: str, skill: str, *, account_name: str = "",
    now: Optional[datetime] = None,
) -> Dict[str, Any]:
    if skill not in SKILLS:
        raise ValueError(f"unknown skill {skill!r}")
    now = now or datetime.now(timezone.utc)
    parts: Dict[str, Callable[[], Any]] = {
        "credits": lambda: _credits_for(user_id, skill),
        "resume": lambda: _resume_for(make_sb(), user_id, skill, now),
        "assigned": lambda: today._visible_assignments_for(
            user_id, account_name, now, read_only=True
        ),
        "groups": lambda: _catalog_groups(make_sb(), skill, user_id),
        "attempts": lambda: _attempts_for(make_sb(), user_id, skill),
        "history": lambda: _history_for(make_sb(), user_id, skill),
    }
    if skill == "speaking":  # the source is written per Speaking response only
        parts["repeat_error"] = lambda: today._run_with_today_context(
            make_sb(), now, lambda: today._safe_repeat_error(user_id))

    def _timed_part(part_name: str, fn: Callable[[], Any]) -> Any:
        from services import server_timing
        _t0 = perf_counter()
        try:
            return fn()
        finally:
            server_timing.record_detail(f"hub_{part_name}", (perf_counter() - _t0) * 1000)

    outcomes = await asyncio.gather(
        *(asyncio.to_thread(contextvars.copy_context().run, _timed_part, pname, fn)
          for pname, fn in parts.items()),
        return_exceptions=True,
    )
    for outcome in outcomes:
        if isinstance(outcome, BaseException) and not isinstance(outcome, Exception):
            raise outcome
    results: Dict[str, Any] = dict(zip(parts, outcomes))
    # FR-112: the starter is read only when the hub will show it (a first
    # visit with every part read), so other visits cost no extra read.
    if _first_visit(results):
        try:
            results["starter"] = await _starter_part(make_sb, skill)
        except Exception as exc:
            results["starter"] = exc
    return assemble_skill_hub(results, user_id=user_id, skill=skill, now=now)


def _first_visit(results: Dict[str, Any]) -> bool:
    if any(isinstance(v, Exception) for v in results.values()):
        return False
    return not results.get("resume") and not results.get("history") and not results.get("attempts")


def assemble_skill_hub(results: Dict[str, Any], *, user_id: str, skill: str,
                       now: datetime) -> Dict[str, Any]:
    failed = set()

    def take(key: str, default: Any) -> Any:
        value = results.get(key)
        if isinstance(value, Exception):
            logger.warning("[skill-hub] part %s failed skill=%s: %s", key, skill,
                           value.__class__.__name__)
            failed.add(key)
            return default
        return value

    credits, credits_degraded = take("credits", (None, False))
    resume = take("resume", [])
    _has_class, rows, assigned_stale = take("assigned", (False, [], False))
    groups = take("groups", [])
    attempts = take("attempts", [])
    history = take("history", [])

    degraded = []
    if credits_degraded or "credits" in failed:
        degraded.append("credits")
    if "resume" in failed:
        degraded.append("resume")
    # Suggestions read the assignments, the catalog and the attempts; any of
    # them missing makes the list incomplete, so the block reports it.
    if failed & {"assigned", "groups", "attempts"} or assigned_stale:
        degraded.append("suggestions")
    if failed & {"groups", "attempts"}:
        degraded.append("catalog")
    if "history" in failed:
        degraded.append("history")

    catalog = [] if failed & {"groups", "attempts"} else build_catalog(groups, attempts)
    suggestions = build_suggestions(
        course_lesson=_course_lesson_for(user_id, skill),
        assigned=[] if assigned_stale else _assigned_suggestions(rows, skill, now),
        error_review=_error_review(results.get("repeat_error")),
        least_practised=(None if failed & {"groups", "attempts"}
                         else _least_practised(groups, attempts, now)),
    )
    # FR-112: the starter only when there is nothing to resume and no attempt
    # yet. A starter that could not be read hides the block; it is optional
    # and never marks the other blocks degraded.
    starter = results.get("starter")
    if isinstance(starter, Exception):
        logger.warning("[skill-hub] starter unavailable skill=%s: %s", skill,
                       starter.__class__.__name__)
        starter = None
    if resume or history or attempts or failed:
        starter = None
    return {
        "skill": skill,
        "credits": credits,
        "resume": resume,
        "starter": starter,
        "suggestions": suggestions,
        "catalog": catalog,
        "catalog_href": CATALOG_HREF[skill],
        "history": history,
        "history_href": HISTORY_HREF[skill],
        "access": _access_for(user_id, skill),
        "degraded": degraded,
    }
