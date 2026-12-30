"""services/cohort_progress_aggregator.py — tiến độ 4 kỹ năng của cả lớp (GĐ 4).

Giai đoạn 4 của docs/CLASS_MANAGEMENT_PLAN_2026-08-02.md.

Builds the student × skill matrix the admin class page renders: for each student
on the roster, how much Speaking / Writing / Reading / Listening they have done,
their most recent band, when they were last active, and how reliably they hand
assigned work in on time.

── Why this is batched, not per-student ────────────────────────────────────

A class of 30 asked skill-by-skill per student is 120 round-trips, and it grows
with the roster. Every skill here is ONE query over the whole class, keyed by the
ids collected up front, then folded in Python.

── Two join keys, on purpose ───────────────────────────────────────────────

Writing hangs off `students.id`; Speaking, Reading and Listening hang off
`students.user_id` — the auth account. A student with `user_id IS NULL` has never
activated, so those three are genuinely empty for them rather than zero-by-error.
The caller gets `activated: false` on that row so the page can say which it is;
rendering "0 lượt" for someone who has no account yet reads as "did nothing",
which is the same lie this programme keeps having to design around.

── Failure is reported, never rounded to zero ──────────────────────────────

Each skill is fetched independently and a failure marks that skill `degraded`.
"0 lượt Reading" is a claim about a student that a query which errored has not
earned — and unlike a slow page, a wrong zero is invisible.
"""

from __future__ import annotations

import logging
from typing import Any, Dict, Iterable, List, Optional, Set

from services.class_membership_service import active_students_for_cohort

from services.class_assignment_service import (
    reconcile_ledger_from_sessions,
    reconcile_test_attempts,
)

logger = logging.getLogger(__name__)

_PAGE = 1000     # PostgREST caps an un-ranged select at this
_ID_CHUNK = 100  # bounds the generated `in.(...)` URL — see class_assignment_service

SKILLS = ("speaking", "writing", "reading", "listening")


def _chunks(items: List[str], size: int = _ID_CHUNK) -> Iterable[List[str]]:
    for i in range(0, len(items), size):
        yield items[i:i + size]


def _paged(db, table: str, columns: str, apply_filters) -> List[Dict[str, Any]]:
    """Every matching row, a page at a time, ordered by id for a stable window."""
    from services import listening_blackeye as blackeye

    def scoped_query():
        selected = columns
        if table == "class_assignments" and columns != "*":
            selected += ",skill,content_id,content_config"
        q = db.table(table).select(selected)
        if table == "listening_test_attempts":
            return blackeye.exclude_tests(db, q)
        return q

    rows: List[Dict[str, Any]] = []
    start = 0
    while True:
        page = (
            apply_filters(scoped_query())
            .order("id")
            .range(start, start + _PAGE - 1)
            .execute()
            .data
        ) or []
        rows.extend(blackeye.generic_assignments(db, page) if table == "class_assignments" else page)
        if len(page) < _PAGE:
            return rows
        start += _PAGE


def _fetch_by_ids(db, table: str, columns: str, key: str, ids: List[str],
                  extra=None) -> List[Dict[str, Any]]:
    """All rows of `table` whose `key` is in `ids` — ids chunked, rows paged."""
    if not ids:
        return []
    out: List[Dict[str, Any]] = []
    for chunk in _chunks(ids):
        def apply(q, c=chunk):
            q = q.in_(key, c)
            return extra(q) if extra else q
        out.extend(_paged(db, table, columns, apply))
    return out


def _ts(value: Any):
    """Dấu thời gian → thời điểm UTC để SO SÁNH (báo cáo săn lỗi #60).

    So chuỗi là so mặt đồng hồ: "08:00+07:00" (01:00 UTC) đứng sau
    "02:00+00:00" dù xảy ra sớm hơn một tiếng. Thiếu múi giờ coi là UTC;
    thiếu hoặc không đọc được thì xuống cuối, không ném.
    """
    from datetime import datetime, timezone

    floor = datetime.min.replace(tzinfo=timezone.utc)
    if not value:
        return floor
    try:
        dt = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return floor
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def _latest(rows: List[Dict[str, Any]], when: str) -> Optional[Dict[str, Any]]:
    dated = [r for r in rows if r.get(when)]
    return max(dated, key=lambda r: _ts(r[when])) if dated else None


def _fold(rows: List[Dict[str, Any]], key: str, when: str,
          band: Optional[str]) -> Dict[str, Dict[str, Any]]:
    """owner id → {attempts, last_activity, last_band}."""
    by_owner: Dict[str, List[Dict[str, Any]]] = {}
    for r in rows:
        owner = r.get(key)
        if owner:
            by_owner.setdefault(owner, []).append(r)

    out: Dict[str, Dict[str, Any]] = {}
    for owner, rs in by_owner.items():
        newest = _latest(rs, when)
        # The most recent band that HAS one — the newest attempt may be ungraded,
        # and showing "—" for a student who has bands is worse than showing the
        # last real one.
        with_band = [r for r in rs if band and r.get(band) is not None]
        newest_banded = _latest(with_band, when) if with_band else None
        # TÁM LƯỢT GẦN NHẤT có band — đủ để bảng vẽ một dải ô đọc-trong-ba-giây.
        #
        # Dựng từ chính `rs` đã đọc, KHÔNG thêm lượt gọi nào. Chỉ giữ con số:
        # "yếu hay không" là câu hỏi của người ĐỌC (so với mục tiêu của em ấy),
        # nên quyết ở đây là chôn một ngưỡng vào tầng gom dữ liệu.
        recent = [r.get(band) for r in _newest_first(with_band, when)[:8]][::-1]
        out[owner] = {
            "attempts":      len(rs),
            "last_activity": newest.get(when) if newest else None,
            "last_band":     newest_banded.get(band) if newest_banded else None,
            "recent_bands":  recent,
        }
    return out


def _newest_first(rows: List[Dict[str, Any]], when: str) -> List[Dict[str, Any]]:
    """Mới nhất trước. Dòng thiếu dấu thời gian xuống cuối, không ném."""
    return sorted(rows, key=lambda r: _ts(r.get(when)), reverse=True)


def _writing_bands(db, essay_ids: List[str]) -> Dict[str, Optional[float]]:
    """essay_id → current overall band.

    The band lives in `writing_feedback_current` (the current-version view), not
    on the essay. Reading it here is what stops the Writing column showing "no
    band" for students who have been graded.
    """
    if not essay_ids:
        return {}
    rows = _fetch_by_ids(
        db, "writing_feedback_current", "id, essay_id, overall_band_score",
        "essay_id", essay_ids,
    )
    return {r["essay_id"]: r.get("overall_band_score") for r in rows if r.get("essay_id")}


def _empty() -> Dict[str, Any]:
    return {"attempts": 0, "last_activity": None, "last_band": None,
            "recent_bands": []}


def _homework_punctuality(db, cohort_id: str, student_ids: List[str],
                          degraded: Optional[List[str]] = None,
                          now: Optional[str] = None,
                          unactivated_ids: Optional[Set[str]] = None) -> Dict[str, Dict[str, Any]]:
    """student_id → {assigned, submitted, late, missing, on_time_pct}.

    Two batched reads for the whole class, not one per student: the cohort's
    assignments, then their items.

    Lateness is DERIVED here from `submitted_at` vs `due_at`, the same rule the
    rest of the programme uses (mig 177). There is no stored flag to read, on
    purpose — a stored one disagrees with the timestamps the moment an admin
    moves a deadline.

    `on_time_pct` divides by HAND-INS, not by everything assigned: dividing by
    the total would drag a punctual student's figure down for work that is not
    even due yet, which is the opposite of what the column is for.
    """
    from datetime import datetime, timezone

    def _at(value: Optional[str]):
        """Parse to an aware instant.

        String comparison is WRONG here and quietly so: `due_at` is stored with
        +07:00 (compose_due_at builds 19:00 giờ Việt Nam) while `submitted_at` is
        written in UTC, so comparing the raw strings compares wall-clock faces
        rather than moments — and a hand-in at 20:00 VN reads as earlier than a
        19:00 VN deadline. Caught by a fixture using both offsets.
        """
        if not value:
            return None
        try:
            dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
        except ValueError:
            logger.warning("[cohort-progress] unparseable timestamp %r", value)
            return None
        # Báo cáo săn lỗi #59: hạn lưu thiếu múi giờ làm phép so với now (có
        # múi giờ) ném TypeError ⇒ cột bài tập của CẢ LỚP hỏng. Coi là UTC.
        return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)

    now_dt = _at(now) or datetime.now(timezone.utc)

    all_assignments = _paged(
        db, "class_assignments", "id, due_at, publish_at, status, skill, cohort_id, content_config",
        lambda q: q.eq("cohort_id", cohort_id).eq("status", "published"),
    )
    # Scheduled assignments that have not opened yet (publish_at > now) must not
    # count as assigned ("đã giao") or missing ("chưa nộp").
    assignments = [
        a for a in all_assignments
        if not ((pub := _at(a.get("publish_at"))) and pub > now_dt)
    ]
    due_by_id = {a["id"]: _at(a.get("due_at")) for a in assignments}
    if not due_by_id:
        # Báo cáo săn lỗi #66: lớp chưa có bài tập là "0 bài", không phải
        # "không đọc được" ({} khiến mọi học viên hiện như lượt đọc hỏng).
        return {sid: {"assigned": 0, "submitted": 0, "late": 0, "missing": 0,
                      "on_time_pct": None} for sid in student_ids}

    # Ba đường ghi sổ, ba đường vá — và mặt đọc nào giáo viên MỞ TRƯỚC cũng phải
    # chạy đủ cả ba, nếu không tab Tiến độ báo "chưa nộp" cho việc đã làm xong,
    # cho tới khi một endpoint khác tình cờ vá hộ.
    #
    #   · Speaking — `PATCH /complete` ghi sổ, nhưng ghi hỏng thì không ai thử lại.
    #   · Reading/Listening — trang làm đề nộp bài mà không biết sổ lớp tồn tại.
    #   · Bài theo buổi — `end_session` ghi best-effort; hỏng ở chặng CUỐI thì
    #     không còn lượt nào sau để gọi lại.
    #
    # Trước đây chỗ này CHỈ chạy đường Reading/Listening, nên hai đường kia phải
    # chờ giáo viên mở đúng tab Bài tập.
    #
    # MỘT KHỐI `try` CHO MỖI ĐƯỜNG. Gộp chung thì đường đầu hỏng là hai đường sau
    # không được thử, dù mọi bảng chúng cần vẫn khoẻ.
    #
    # Best-effort: vá hỏng thì vẫn vẽ ba kỹ năng kia, và cột bài tập chỉ CŨ chứ
    # không sai theo kiểu mới. Nhưng phải NÓI RA — đưa con số cũ ra như thể nó
    # là sự thật đúng là cách "chưa nộp" hiện lên cho bài đã nộp.
    from services.quiz_service import reconcile_course_items

    # Lọc sẵn bằng cột `skill` mà lượt đọc trên ĐÃ lấy về. Mỗi đường vá tự đọc
    # lại `class_assignments` (và `class_assignment_items`) để biết bài nào là
    # của nó; đưa cả danh sách sang thì một lớp chỉ học Reading vẫn phải trả
    # lượt đọc cho hai câu hỏi đã có sẵn đáp án ngay đây.
    by_skill = {}
    for a in assignments:
        by_skill.setdefault(a.get("skill"), []).append(a["id"])
    speaking_ids = by_skill.get("speaking", [])
    course_ids = by_skill.get("course", [])

    for what, fn in (
        ("speaking", lambda: reconcile_ledger_from_sessions(db, speaking_ids)),
        ("test-attempts", lambda: reconcile_test_attempts(db, assignments)),
        ("course", lambda: reconcile_course_items(db, course_ids)),
    ):
        try:
            fn()
        except Exception as exc:
            logger.warning("[cohort-progress] %s reconcile failed: %s", what, exc)
            # Một lần thôi: ba đường cùng hỏng vẫn là một lời cảnh báo, và danh
            # sách này đi thẳng ra câu trả lời.
            if degraded is not None and "homework_stale" not in degraded:
                degraded.append("homework_stale")

    items = _fetch_by_ids(
        db, "class_assignment_items", "id, assignment_id, student_id, submitted_at",
        "assignment_id", list(due_by_id),
    )

    acc: Dict[str, Dict[str, int]] = {}
    for it in items:
        sid = it.get("student_id")
        if not sid:
            continue
        bucket = acc.setdefault(sid, {"assigned": 0, "submitted": 0, "late": 0, "missing": 0})
        bucket["assigned"] += 1
        due = due_by_id.get(it["assignment_id"])
        submitted_at = _at(it.get("submitted_at"))
        if it.get("submitted_at"):
            bucket["submitted"] += 1
            if due and submitted_at and submitted_at > due:
                bucket["late"] += 1
        elif due and due < now_dt:
            # Mục 920 · D-1192: học viên chưa có tài khoản không cộng missing.
            if not (unactivated_ids and sid in unactivated_ids):
                bucket["missing"] += 1

    out: Dict[str, Dict[str, Any]] = {}
    for sid in student_ids:
        b = acc.get(sid)
        if not b:
            out[sid] = {"assigned": 0, "submitted": 0, "late": 0, "missing": 0,
                        "on_time_pct": None}
            continue
        out[sid] = {
            **b,
            # None, not 0: a student who has handed nothing in yet is not
            # "always late", they simply have no record either way.
            "on_time_pct": (round((b["submitted"] - b["late"]) / b["submitted"] * 100)
                            if b["submitted"] else None),
        }
    return out


def cohort_progress(db, cohort_id: str) -> Dict[str, Any]:
    """Per-student progress across the four skills for one class.

    Returns {students: [...], degraded: [...]}. `degraded` names the skills whose
    query failed; those cells come back as None rather than zero so the page can
    show "không đọc được" instead of inventing a fact.
    """
    students = active_students_for_cohort(
        db, cohort_id, "id, student_code, full_name, user_id, target_band")
    if not students:
        return {"students": [], "degraded": []}

    student_ids = [s["id"] for s in students]
    user_ids = [s["user_id"] for s in students if s.get("user_id")]

    degraded: List[str] = []
    folded: Dict[str, Dict[str, Dict[str, Any]]] = {}

    def gather(skill: str, table: str, columns: str, key: str, ids: List[str],
               when: str, band: Optional[str], extra=None) -> None:
        try:
            rows = _fetch_by_ids(db, table, columns, key, ids, extra)
            folded[skill] = _fold(rows, key, when, band)
        except Exception as exc:
            logger.warning("[cohort-progress] %s failed: %s", skill, exc)
            degraded.append(skill)

    try:
        from services.speaking_session_links import (
            attempt_complete_band,
            is_full_test_with_attempt,
        )

        spk_rows = _fetch_by_ids(
            db,
            "sessions",
            "id, user_id, started_at, overall_band, status, mode, part, sitting_id, full_test_attempt_id",
            "user_id",
            user_ids,
            extra=lambda q: q.eq("status", "completed"),
        )
        attempt_ids = sorted({
            str(r["full_test_attempt_id"])
            for r in spk_rows
            if is_full_test_with_attempt(r)
        })
        siblings_by_attempt: Dict[tuple[str, str], List[Dict[str, Any]]] = {}
        if attempt_ids and user_ids:
            for u_chunk in _chunks(user_ids):
                for a_chunk in _chunks(attempt_ids):
                    sibs = _paged(
                        db,
                        "sessions",
                        "id, user_id, part, status, mode, overall_band, sitting_id, full_test_attempt_id",
                        lambda q, uc=u_chunk, ac=a_chunk: q.in_("user_id", uc).in_("full_test_attempt_id", ac),
                    )
                    for sib in sibs:
                        att = sib.get("full_test_attempt_id")
                        if att:
                            siblings_by_attempt.setdefault((str(sib.get("user_id") or ""), str(att)), []).append(sib)

        # Group test_full rows sharing full_test_attempt_id into 1 logical attempt.
        # Empty exclusion set keeps the teacher view's existing visibility rule.
        grouped_ft: Dict[tuple[str, str], List[Dict[str, Any]]] = {}
        logical_spk: List[Dict[str, Any]] = []
        for r in spk_rows:
            if is_full_test_with_attempt(r):
                grouped_ft.setdefault((str(r["user_id"]), str(r["full_test_attempt_id"])), []).append(r)
            else:
                logical_spk.append(r)
        for (owner, att_id), att_rows in grouped_ft.items():
            newest = _latest(att_rows, "started_at")
            # Legacy 1-part rows count as 1 attempt without a band (D-518).
            avg_band = attempt_complete_band(siblings_by_attempt.get((owner, att_id), ()), set())
            logical_spk.append({
                "user_id": owner,
                "started_at": newest.get("started_at") if newest else None,
                "overall_band": avg_band,
            })
        folded["speaking"] = _fold(logical_spk, "user_id", "started_at", "overall_band")
    except Exception as exc:
        logger.warning("[cohort-progress] speaking failed: %s", exc)
        degraded.append("speaking")

    # Writing keys off students.id, not the auth account — a student can have
    # essays entered by an admin before they ever activate.
    #
    # Soft-deleted essays are excluded and the band comes from
    # writing_feedback_current, matching what admin_writing_cohorts already
    # shows. Counting deleted rows, or leaving the band blank, would put two
    # admin screens at odds about the same student.
    try:
        try:
            essays = _fetch_by_ids(
                db, "writing_essays", "id, student_id, created_at, status, is_self_practice, sitting_id",
                "student_id", student_ids,
                extra=lambda q: q.is_("deleted_at", "null"),
            )
        except Exception as exc:
            from services.writing_self_practice import is_missing_column_error
            if not is_missing_column_error(exc, "is_self_practice"):
                raise
            essays = _fetch_by_ids(
                db, "writing_essays", "id, student_id, created_at, status, sitting_id",
                "student_id", student_ids,
                extra=lambda q: q.is_("deleted_at", "null"),
            )
        # Writing tự luyện được lọc bỏ có chủ ý để khớp admin_writing_cohorts.py.
        essays = [e for e in essays if not e.get("is_self_practice")]
        # Mục 1348 · D-1794: reuse 1340's mock blind-trial check so graded mock
        # essays never leak machine bands into last_band / recent_bands. Only
        # check the flag when at least one graded mock essay exists, once per
        # request, and fail closed (hide band) if the flag check raises.
        has_unreviewed_mock = any(
            e.get("sitting_id") is not None and e.get("status") == "graded"
            for e in essays
        )
        if has_unreviewed_mock:
            from services.essay_service import is_mock_blind_trial_active
            try:
                hide_unreviewed_mock_band = bool(is_mock_blind_trial_active())
            except Exception as exc:  # noqa: BLE001 — fail closed: hide band, keep table
                logger.warning("[cohort-progress] blind-trial check failed: %s", exc.__class__.__name__)
                hide_unreviewed_mock_band = True
        else:
            hide_unreviewed_mock_band = False
        bands = _writing_bands(db, [e["id"] for e in essays])
        for e in essays:
            is_blind_row = (
                hide_unreviewed_mock_band
                and e.get("sitting_id") is not None
                and e.get("status") == "graded"
            )
            e["_band"] = None if is_blind_row else bands.get(e["id"])
        folded["writing"] = _fold(essays, "student_id", "created_at", "_band")
    except Exception as exc:
        logger.warning("[cohort-progress] writing failed: %s", exc)
        degraded.append("writing")

    gather("reading", "reading_test_attempts",
           "id, user_id, submitted_at, band_estimate",
           "user_id", user_ids, "submitted_at", "band_estimate",
           extra=lambda q: q.eq("status", "submitted"))

    # Listening = submitted tests PLUS completed dictation sessions PLUS
    # listening_attempts (segment_idx IS NULL -> 1/row; segment_idx IS NOT NULL
    # -> 1 per (user_id, exercise_id) because the table has no attempt id).
    #
    # The BAND stays test-only: dictation/exercises report accuracy, not an IELTS band.
    try:
        tests = _fetch_by_ids(
            db, "listening_test_attempts", "id, user_id, submitted_at, band_estimate",
            "user_id", user_ids, extra=lambda q: q.eq("status", "submitted"),
        )
        dictation = _fetch_by_ids(
            db, "dictation_sessions", "id, user_id, completed_at",
            "user_id", user_ids, extra=lambda q: q.not_.is_("completed_at", "null"),
        )
        exercises_raw = _fetch_by_ids(
            db, "listening_attempts", "id, user_id, exercise_id, segment_idx, created_at",
            "user_id", user_ids,
        )
        # Re-doing the same segmented exercise does not add extra attempts
        # because listening_attempts has no attempt id column.
        exercises: List[Dict[str, Any]] = []
        seg_latest: Dict[tuple[str, str], Dict[str, Any]] = {}
        for row in exercises_raw:
            if row.get("segment_idx") is None:
                exercises.append(row)
            else:
                key = (str(row.get("user_id") or ""), str(row.get("exercise_id") or ""))
                prev = seg_latest.get(key)
                if prev is None or _ts(row.get("created_at")) > _ts(prev.get("created_at")):
                    seg_latest[key] = row
        exercises.extend(seg_latest.values())

        listening = _fold(tests, "user_id", "submitted_at", "band_estimate")
        for extra_source in (
            _fold(dictation, "user_id", "completed_at", None),
            _fold(exercises, "user_id", "created_at", None),
        ):
            for owner, extra_rows in extra_source.items():
                cur = listening.setdefault(owner, _empty())
                cur["attempts"] += extra_rows["attempts"]
                cur["last_activity"] = max(
                    [x for x in (cur["last_activity"], extra_rows["last_activity"]) if x],
                    key=_ts, default=None,
                )
        folded["listening"] = listening
    except Exception as exc:
        logger.warning("[cohort-progress] listening failed: %s", exc)
        degraded.append("listening")

    unactivated_ids = {s["id"] for s in students if not s.get("user_id")}
    homework: Dict[str, Dict[str, Any]] = {}
    try:
        homework = _homework_punctuality(
            db, cohort_id, student_ids, degraded, unactivated_ids=unactivated_ids,
        )
    except Exception as exc:
        logger.warning("[cohort-progress] homework punctuality failed: %s", exc)
        degraded.append("homework")

    out = []
    for s in students:
        uid = s.get("user_id")
        row: Dict[str, Any] = {
            "student_id":   s["id"],
            "student_code": s.get("student_code"),
            "name":         s.get("full_name") or "",
            # No account = the three user-keyed skills are genuinely empty, not
            # zero-by-error. The page says which.
            "activated":    bool(uid),
            "target_band":  s.get("target_band"),
            "skills":       {},
        }
        for skill in SKILLS:
            if skill in degraded:
                row["skills"][skill] = None      # unknown, NOT zero
                continue
            owner = s["id"] if skill == "writing" else uid
            row["skills"][skill] = folded.get(skill, {}).get(owner) or _empty()
        # null, not zeros, when the ledger read failed — same rule as the skills.
        row["homework"] = None if "homework" in degraded else homework.get(s["id"])
        out.append(row)

    return {"students": out, "degraded": degraded}
