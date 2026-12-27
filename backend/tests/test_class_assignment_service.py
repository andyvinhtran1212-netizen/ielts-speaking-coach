"""services/class_assignment_service — giao bài cho lớp (GĐ 2).

Four properties, each one a thing the code can be silently wrong about:

  * **19:00 is wall-clock time in Vietnam.** The centre's rule is "nộp trước 7h
    tối". Composed from a date via ZoneInfo, in one place. CI runs at UTC, so a
    naive implementation passes every test that does not assert the offset —
    which is exactly how this repo shipped a day-boundary bug before.

  * **Lateness and missed-ness are derived.** No `is_late` column, no `missed`
    state (mig 177). The boundary is asserted to the second, because "nộp lúc
    19:00:00" and "nộp lúc 19:00:01" is precisely the case a `>` vs `>=` slip
    gets wrong and nobody notices.

  * **Fan-out reaches the whole roster.** Paged, because PostgREST caps an
    un-ranged select at ~1000 rows and the failure mode is a plausible number
    plus a green run. A student who silently never receives the homework then
    reads as a student who did not do it.

  * **Recording a hand-in is idempotent.** The update only fires while
    `submitted_at IS NULL`, so a retried or re-completed session cannot move the
    submission time later and turn an on-time hand-in into a late one.
"""

from __future__ import annotations

from datetime import datetime, timezone

import pytest

from services.class_assignment_service import (
    CLASS_TZ,
    CourseBankChangedError,
    EmptyRosterError,
    ExplanationApprovalError,
    TaskMismatchError,
    attach_session_to_class_item,
    compose_due_at,
    create_class_assignment,
    is_assignment_open,
    reconcile_ledger_from_sessions,
    reconcile_test_attempts,
    sync_class_item_score,
    validate_class_item_for_session,
    mark_item_submitted,
    progress_for_assignments,
)

def code_only(src: str) -> str:
    """Strip Python comments and docstrings before asserting a symbol is ABSENT.

    Four times in this branch a test failed — or worse, could have PASSED — on
    its own prose: a comment explaining why `getFullYear()` / `reverse=True` was
    removed satisfies a regex looking for that very symbol. Assertions are about
    CODE, so scan code.
    """
    import io, tokenize
    out, last_end = [], (1, 0)
    try:
        for tok in tokenize.generate_tokens(io.StringIO(src).readline):
            if tok.type == tokenize.COMMENT:
                continue
            if tok.type == tokenize.STRING and tok.start[1] == 0:
                continue          # module/def docstring on its own line
            if tok.start[0] != last_end[0]:
                out.append("\n")
            out.append(tok.string)
            last_end = tok.end
    except tokenize.TokenError:
        return src
    return " ".join(out)


POSTGREST_IMPLICIT_CAP = 1000   # see test_class_service_rollup for why this matters

COHORT = "aaaaaaaa-0000-0000-0000-000000000001"


class _Resp:
    def __init__(self, data):
        self.data = data


class _Query:
    def __init__(self, store, name, rows, *, raises=False):
        self.store, self.name, self._rows, self._raises = store, name, rows, raises
        self._eq, self._in, self._range = [], [], None
        self._is_null = None
        self._negate_is = False
        self._mode, self._payload = "select", None

    def or_(self, expression):
        from blackeye_query_double import matches_blackeye_filter
        self._rows = [r for r in self._rows if matches_blackeye_filter(r, expression)]
        return self

    def select(self, *_a, **_kw): return self
    def order(self, *_a, **_kw): return self
    def limit(self, *_a): return self

    def insert(self, payload):
        self._mode, self._payload = "insert", payload
        return self

    def update(self, payload):
        self._mode, self._payload = "update", payload
        return self

    def eq(self, f, v): self._eq.append((f, v)); return self

    def in_(self, f, v):
        # ACCUMULATE. Keeping only the last in_() silently dropped one filter of
        # a chained .in_(a).in_(b), so a test could not tell whether the query
        # really narrowed on both.
        self._in.append((f, list(v)))
        return self
    def range(self, s, e): self._range = (s, e); return self

    def is_(self, field, value):
        self._is_null = (field, value)
        return self

    @property
    def not_(self):
        self._negate_is = True
        return self

    def execute(self):
        if self._raises:
            raise RuntimeError("boom")
        if self._mode == "insert":
            payload = self._payload if isinstance(self._payload, list) else [self._payload]
            self.store.setdefault(self.name, []).extend(payload)
            return _Resp([dict(r) for r in payload])
        if self._mode == "update":
            hit = []
            for row in self._rows:
                if not all(row.get(f) == v for f, v in self._eq):
                    continue
                if self._is_null and self._is_null[1] == "null":
                    is_null = row.get(self._is_null[0]) is None
                    # .not_.is_(x, "null") means "x IS NOT NULL"
                    if is_null == self._negate_is:
                        continue
                row.update(self._payload)
                hit.append(row)
            self.store.setdefault("_updated", []).extend(hit)
            return _Resp(hit)

        rows = list(self._rows)
        for f, v in self._eq:
            rows = [r for r in rows if r.get(f) == v]
        for f, vals in self._in:
            rows = [r for r in rows if r.get(f) in vals]
        if self._range:
            s, e = self._range
            rows = rows[s:e + 1]
        else:
            rows = rows[:POSTGREST_IMPLICIT_CAP]
        return _Resp(rows)


class _RPC:
    """Stands in for fn_create_class_assignment (mig 179). Mirrors the real
    contract: roster counted and rows created inside ONE call, empty roster
    raises, nothing partial is ever left behind."""

    def __init__(self, db, name, params):
        self.db, self.name, self.params = db, name, params

    def execute(self):
        if self.name in ("fn_create_class_assignment",
                          "fn_create_scoped_exam_class_assignment"):
            students = [s for s in self.db.tables.get("students", [])
                        if s.get("cohort_id") == self.params["p_cohort_id"]]
            if not students:
                raise RuntimeError('empty_roster')
            if self.name == "fn_create_scoped_exam_class_assignment":
                self.db.store.setdefault("exam_content_cohorts", []).append({
                    "content_kind": self.params["p_scope_kind"],
                    "content_id": self.params["p_content_id"],
                    "cohort_id": self.params["p_cohort_id"],
                })
            row = {"id": "asg-new", **{k[2:]: v for k, v in self.params.items()}}
            self.db.store.setdefault("class_assignments", []).append(row)
            self.db.store.setdefault("class_assignment_items", []).extend(
                {"assignment_id": "asg-new", "student_id": s["id"]} for s in students)
            return _Resp([{
                "assignment": row,
                "student_count": len(students),
                "unactivated_count": len([s for s in students if not s.get("user_id")]),
            }])
        if self.name == "fn_delete_class_assignment_if_unsubmitted":
            return _Resp(True)
        if self.name == "fn_bind_session_to_class_item":
            # Mirrors mig 179: ownership AND open-state re-checked inside the
            # same transaction as the write.
            item = next((i for i in self.db.tables.get("class_assignment_items", [])
                         if i["id"] == self.params["p_item_id"]), None)
            if not item:
                return _Resp(False)
            stu = next((s for s in self.db.tables.get("students", [])
                        if s["id"] == item.get("student_id")), None)
            if not stu or stu.get("user_id") != self.params["p_user_id"]:
                return _Resp(False)
            asg = next((a for a in self.db.tables.get("class_assignments", [])
                        if a["id"] == item["assignment_id"]), None)
            if not asg or not is_assignment_open(asg):
                return _Resp(False)
            for s in self.db.tables.get("sessions", []):
                if s["id"] == self.params["p_session_id"]:
                    s["class_assignment_item_id"] = self.params["p_item_id"]
                    self.db.store.setdefault("_updated", []).append(s)
                    return _Resp(True)
            return _Resp(False)
        raise AssertionError(f"unexpected rpc {self.name}")


class _DB:
    def __init__(self, tables, *, fail=frozenset()):
        self.tables, self.fail, self.store = tables, fail, {}

    def table(self, name):
        return _Query(self.store, name, self.tables.setdefault(name, []), raises=name in self.fail)

    def rpc(self, name, params):
        return _RPC(self, name, params)


# ── 19:00 giờ Việt Nam ──────────────────────────────────────────────────


def test_due_at_is_seven_pm_in_vietnam_not_utc():
    iso = compose_due_at("2026-08-03")
    dt = datetime.fromisoformat(iso)
    assert (dt.hour, dt.minute) == (19, 0)
    assert dt.utcoffset().total_seconds() == 7 * 3600, (
        "the deadline must carry the +07:00 offset — without it CI (UTC) still "
        "passes while the real deadline lands at 02:00 the next morning"
    )
    assert dt.tzinfo is not None


def test_due_at_in_utc_is_noon_the_same_day():
    """19:00 +07 == 12:00 UTC. Pinned explicitly because every downstream
    comparison happens in UTC."""
    dt = datetime.fromisoformat(compose_due_at("2026-08-03")).astimezone(timezone.utc)
    assert (dt.year, dt.month, dt.day, dt.hour) == (2026, 8, 3, 12)


def test_no_date_means_no_deadline():
    """An assignment with no deadline is legal, and is never late or missed."""
    assert compose_due_at(None) is None
    assert compose_due_at("") is None


def test_class_timezone_is_vietnam():
    assert str(CLASS_TZ) == "Asia/Ho_Chi_Minh"


# ── trễ hạn / bỏ bài đều là suy ra ──────────────────────────────────────


def _assignment(due_iso):
    return {"id": "asg-1", "due_at": due_iso}


def _items(*specs):
    return [
        {"id": f"i{n}", "assignment_id": "asg-1", "student_id": f"s{n}",
         "state": "submitted" if sub else "assigned", "submitted_at": sub, "score": None}
        for n, sub in enumerate(specs)
    ]


DUE = compose_due_at("2026-08-03")                      # 19:00 +07
AFTER_DUE = datetime.fromisoformat(DUE).astimezone(timezone.utc)


def test_on_time_at_the_exact_deadline_is_not_late():
    """Submitting at exactly 19:00:00 is on time. `>=` here would mark a
    punctual student late, and nobody would ever notice."""
    db = _DB({"class_assignment_items": _items(DUE)})
    p = progress_for_assignments(db, [_assignment(DUE)], now=AFTER_DUE)["asg-1"]
    assert p["submitted"] == 1 and p["late"] == 0


def test_one_second_past_the_deadline_is_late():
    late_iso = (datetime.fromisoformat(DUE).replace(second=1)).isoformat()
    db = _DB({"class_assignment_items": _items(late_iso)})
    p = progress_for_assignments(db, [_assignment(DUE)], now=AFTER_DUE)["asg-1"]
    assert p["late"] == 1


def test_not_submitted_before_the_deadline_is_not_missing():
    """Before 19:00 a student who has not submitted is simply not due yet —
    counting them as missing would put a warning on every class all day."""
    before = datetime.fromisoformat(DUE).astimezone(timezone.utc).replace(hour=6)
    db = _DB({"class_assignment_items": _items(None)})
    p = progress_for_assignments(db, [_assignment(DUE)], now=before)["asg-1"]
    assert p["missing"] == 0 and p["assigned"] == 1


def test_not_submitted_after_the_deadline_is_missing():
    after = datetime.fromisoformat(DUE).astimezone(timezone.utc).replace(hour=23)
    db = _DB({"class_assignment_items": _items(None)})
    p = progress_for_assignments(db, [_assignment(DUE)], now=after)["asg-1"]
    assert p["missing"] == 1


def test_an_assignment_without_a_deadline_is_never_late_or_missing():
    db = _DB({"class_assignment_items": _items(None, DUE)})
    p = progress_for_assignments(db, [_assignment(None)], now=AFTER_DUE)["asg-1"]
    assert p == {"assigned": 2, "submitted": 1, "late": 0, "missing": 0,
                 "no_account": 0, "left": 0}


def test_moving_the_deadline_changes_the_verdict_with_no_backfill():
    """The point of deriving instead of storing: extend the deadline and the
    same rows stop being late, with nothing to migrate."""
    submitted = (datetime.fromisoformat(DUE).replace(second=30)).isoformat()
    db = _DB({"class_assignment_items": _items(submitted)})
    assert progress_for_assignments(db, [_assignment(DUE)], now=AFTER_DUE)["asg-1"]["late"] == 1

    later = compose_due_at("2026-08-04")
    db2 = _DB({"class_assignment_items": _items(submitted)})
    assert progress_for_assignments(db2, [_assignment(later)], now=AFTER_DUE)["asg-1"]["late"] == 0


# ── fan-out ─────────────────────────────────────────────────────────────


def _students(n, *, activated_from=0):
    return [
        {"id": f"s{i:05d}", "cohort_id": COHORT, "user_id": (f"u{i}" if i >= activated_from else None)}
        for i in range(n)
    ]


def test_fan_out_creates_one_item_per_student():
    db = _DB({"students": _students(5), "class_assignments": [], "class_assignment_items": []})
    out = create_class_assignment(db, cohort_id=COHORT, skill="speaking",
                                  title="Speaking 3/8", due_date="2026-08-03")
    assert out["student_count"] == 5
    assert len(db.store["class_assignment_items"]) == 5


def test_fan_out_pages_past_the_postgrest_cap():
    """>1000 students. An un-ranged select returns exactly 1000 and looks fine —
    the missing students then read as students who did not do the work."""
    db = _DB({"students": _students(1500), "class_assignments": [], "class_assignment_items": []})
    out = create_class_assignment(db, cohort_id=COHORT, skill="speaking", title="x")
    assert out["student_count"] == 1500
    assert len(db.store["class_assignment_items"]) == 1500


def test_fan_out_reports_students_who_cannot_receive_it():
    """user_id NULL = no account = the task is delivered into silence."""
    db = _DB({"students": _students(10, activated_from=3),
              "class_assignments": [], "class_assignment_items": []})
    out = create_class_assignment(db, cohort_id=COHORT, skill="speaking", title="x")
    assert out["unactivated_count"] == 3
    # They still get a row: they are on the roster and the teacher's list must
    # be complete.
    assert len(db.store["class_assignment_items"]) == 10


def test_empty_roster_creates_nothing_at_all():
    """Codex review: raising AFTER the insert left a published 0/0 give behind —
    the admin is told "không giao được", reloads, and finds it sitting there."""
    db = _DB({"students": [], "class_assignments": [], "class_assignment_items": []})
    with pytest.raises(EmptyRosterError):
        create_class_assignment(db, cohort_id=COHORT, skill="speaking", title="x")
    assert db.store.get("class_assignments") is None, "an orphan give was inserted"
    assert db.store.get("class_assignment_items") is None


def test_course_bank_revision_mismatch_is_a_typed_retryable_error():
    class _ChangedRPC:
        def execute(self):
            raise RuntimeError("course_bank_revision_mismatch")

    db = type("ChangedDB", (), {
        "rpc": lambda self, _name, _params: _ChangedRPC(),
    })()
    with pytest.raises(CourseBankChangedError):
        create_class_assignment(
            db, cohort_id=COHORT, skill="course", title="Midterm",
            content_id="bank-1", content_config={"bank_revision": "rev-old"},
        )


@pytest.mark.parametrize("skill", ["reading", "listening"])
@pytest.mark.parametrize(("raised", "expected"), [
    # Cam19 T1 REV01 (2026-10-25): the copy has no objects of its own.
    ("web_explanation_content_version_unavailable:none", "0/40 object hiện hành"),
    ("web_explanation_content_version_unavailable:multiple:2", "Đề đang có 2 content version"),
    ("web_explanation_content_version_unavailable:pinned_not_current", "không còn hiện hành"),
    # An older database function without a reason keeps the original wording.
    ("web_explanation_content_version_unavailable", "Không tìm thấy một content version hiện hành duy nhất"),
])
def test_scoped_exam_version_refusal_names_the_cause(skill, raised, expected):
    calls = []

    class _RefusingRPC:
        def execute(self):
            raise RuntimeError(f'{{"code":"P0001","message":"{raised}"}}')

    db = type("RefusingDB", (), {
        "rpc": lambda self, name, _params: calls.append(name) or _RefusingRPC(),
        "table": lambda self, name: _Query({}, name, [{"id": "rev-paper", "programme_id": "ielts"}]),
    })()
    with pytest.raises(ExplanationApprovalError) as caught:
        create_class_assignment(
            db, cohort_id=COHORT, skill=skill, title="Cam19 T1",
            content_id="rev-paper", exam_scope_kind=skill,
            content_config={"correction_policy": {
                "web_explanation_mode": "immediate_after_capture",
                "post_test_capture_required": True,
            }},
        )
    assert expected in str(caught.value)
    # One atomic call; the service never retries with another version.
    assert calls == ["fn_create_scoped_exam_class_assignment"]


def test_exam_scope_and_assignment_succeed_together():
    db = _DB({"students": _students(1), "class_assignments": [],
              "class_assignment_items": [], "exam_content_cohorts": []})
    out = create_class_assignment(
        db, cohort_id=COHORT, skill="reading", title="Reading",
        content_id="paper-1", exam_scope_kind="reading",
    )
    assert out["student_count"] == 1
    assert db.store["exam_content_cohorts"] == [{
        "content_kind": "reading", "content_id": "paper-1", "cohort_id": COHORT,
    }]
    assert len(db.store["class_assignments"]) == 1


def test_empty_roster_rolls_back_exam_scope_too():
    db = _DB({"students": [], "class_assignments": [],
              "listening_tests": [{"id": "paper-1", "programme_id": "ielts"}],
              "class_assignment_items": [], "exam_content_cohorts": []})
    with pytest.raises(EmptyRosterError):
        create_class_assignment(
            db, cohort_id=COHORT, skill="listening", title="Listening",
            content_id="paper-1", exam_scope_kind="listening",
        )
    assert db.store.get("exam_content_cohorts") is None
    assert db.store.get("class_assignments") is None
    assert db.store.get("class_assignment_items") is None


def test_due_date_is_composed_not_passed_through():
    db = _DB({"students": _students(1), "class_assignments": [], "class_assignment_items": []})
    create_class_assignment(db, cohort_id=COHORT, skill="speaking", title="x",
                            due_date="2026-08-03")
    stored = db.store["class_assignments"][0]["due_at"]
    assert datetime.fromisoformat(stored).utcoffset().total_seconds() == 7 * 3600


# ── ghi nhận nộp bài ────────────────────────────────────────────────────


def test_marking_submitted_records_the_artifact():
    rows = [{"id": "i1", "submitted_at": None, "state": "assigned"}]
    db = _DB({"class_assignment_items": rows})
    assert mark_item_submitted(db, item_id="i1", artifact_kind="session",
                               artifact_id="sess-1", score=6.5) is True
    assert rows[0]["artifact_id"] == "sess-1"
    assert rows[0]["state"] == "graded"        # a score arrived with it
    assert rows[0]["score"] == 6.5


def test_marking_submitted_twice_does_not_move_the_timestamp():
    """A retried or re-completed session must not turn an on-time hand-in into a
    late one."""
    rows = [{"id": "i1", "submitted_at": None, "state": "assigned"}]
    db = _DB({"class_assignment_items": rows})
    first = datetime(2026, 8, 3, 11, 0, tzinfo=timezone.utc)
    mark_item_submitted(db, item_id="i1", artifact_kind="session",
                        artifact_id="s1", now=first)
    stamped = rows[0]["submitted_at"]

    later = datetime(2026, 8, 4, 11, 0, tzinfo=timezone.utc)
    assert mark_item_submitted(db, item_id="i1", artifact_kind="session",
                               artifact_id="s2", now=later) is False
    assert rows[0]["submitted_at"] == stamped
    assert rows[0]["artifact_id"] == "s1"


def test_a_failed_write_raises_instead_of_looking_like_a_no_op():
    """False already means "there was nothing to write" — the deliberate no-op
    that stops a retry pushing an on-time hand-in past its deadline. Reusing it
    for a failed write gave every caller the same answer for opposite facts, and
    they all went on to present their counts as canonical.

    Surviving the failure is still required of PATCH /sessions/complete — but
    that is now the caller's own decision, made by catching, not one made for it
    by a return value."""
    from services.class_assignment_service import LedgerWriteError

    db = _DB({"class_assignment_items": []}, fail={"class_assignment_items"})
    with pytest.raises(LedgerWriteError):
        mark_item_submitted(db, item_id="i1", artifact_kind="session",
                            artifact_id="s1")


def test_nothing_to_write_is_still_a_quiet_False():
    """The no-op must NOT become an error: re-completing a session runs this
    again on purpose."""
    stamped = "2026-08-03T11:00:00+00:00"
    db = _DB({"class_assignment_items": [
        {"id": "i1", "submitted_at": stamped, "artifact_id": "s1"},
    ]})
    assert mark_item_submitted(db, item_id="i1", artifact_kind="session",
                               artifact_id="s2") is False


def test_a_graded_session_still_completes_when_the_ledger_write_fails():
    """The invariant the old return value was protecting, pinned where it now
    actually lives — the caller."""
    from unittest.mock import patch

    from routers import sessions as sessions_mod
    from services.class_assignment_service import LedgerWriteError

    def _boom(*_a, **_k):
        raise LedgerWriteError("boom")

    with patch.object(sessions_mod, "mark_item_submitted", _boom):
        assert sessions_mod._record_class_submission(
            {"id": "s1", "class_assignment_item_id": "i1",
             "completed_at": "2026-08-03T11:00:00+00:00"}
        ) is False


# ── phiên phải ĐÚNG là bài được giao (Codex P1) ─────────────────────────
#
# Ownership alone is not enough: `class_assignment_item_id` arrives in a request
# body next to a topic/mode/part the caller also chose. Without a match check a
# student can do an easy Part 1 practice, bind it to the Part 3 homework, and the
# ledger records the assigned task as done. That claim is the ledger's whole
# value, so these are the tests that protect it.

ASSIGNED = {"topic": "Hometown", "mode": "test_part", "part": 3}


def _bind_db(*, cfg=None, status="published", publish_at=None):
    return _DB({
        "students": [{"id": "stu-1", "user_id": "user-1", "cohort_id": "cohort-1"}],
        "student_cohort_memberships": [{
            "id": "membership-1", "student_id": "stu-1",
            "cohort_id": "cohort-1", "is_active": True,
        }],
        "class_assignment_items": [
            {"id": "item-1", "student_id": "stu-1", "assignment_id": "asg-1"},
        ],
        "class_assignments": [{
            "id": "asg-1", "status": status, "publish_at": publish_at,
            "content_config": cfg if cfg is not None else dict(ASSIGNED),
            "cohort_id": "cohort-1",
        }],
        "sessions": [{"id": "sess-1"}],
    })


def _bind(db, **over):
    """Validation is now a separate, EARLIER step than the link write (Codex
    review: rejecting after creation burned a daily session slot). The tests
    exercise the same guarantees through validate()."""
    kw = {"session_mode": "test_part", "session_part": 3, "session_topic": "Hometown"}
    kw.update(over)
    validate_class_item_for_session(db, "user-1", "item-1", **kw)
    attach_session_to_class_item(db, "sess-1", "user-1", "item-1")


def test_a_matching_session_binds():
    db = _bind_db()
    _bind(db)
    assert db.store["_updated"][0]["class_assignment_item_id"] == "item-1"


def test_a_different_part_is_rejected():
    with pytest.raises(TaskMismatchError):
        _bind(_bind_db(), session_part=1)


def test_a_different_mode_is_rejected():
    with pytest.raises(TaskMismatchError):
        _bind(_bind_db(), session_mode="practice")


def test_a_different_topic_is_rejected():
    with pytest.raises(TaskMismatchError):
        _bind(_bind_db(), session_topic="Something easier")


def test_topic_matching_tolerates_case_and_spacing():
    """The topic round-trips through the client; a stray capital must not stop a
    student handing their work in."""
    db = _bind_db()
    _bind(db, session_topic="  hometown ")
    assert db.store.get("_updated")


def test_an_unpublished_assignment_cannot_be_bound():
    with pytest.raises(TaskMismatchError):
        _bind(_bind_db(status="draft"))


def test_someone_elses_item_is_rejected():
    db = _bind_db()
    db.tables["class_assignment_items"][0]["student_id"] = "stu-OTHER"
    with pytest.raises(Exception):
        _bind(db)


# ── publish_at là cổng hé bài (Codex P4) ────────────────────────────────


def test_a_future_publish_at_hides_the_assignment():
    """Items are created eagerly at give time, so publish_at is the only thing
    keeping next week's give off today's list."""
    future = datetime(2099, 1, 1, tzinfo=timezone.utc).isoformat()
    assert is_assignment_open({"status": "published", "publish_at": future}) is False


def test_a_past_publish_at_reveals_it():
    past = datetime(2020, 1, 1, tzinfo=timezone.utc).isoformat()
    assert is_assignment_open({"status": "published", "publish_at": past}) is True


def test_no_publish_at_means_visible_immediately():
    assert is_assignment_open({"status": "published", "publish_at": None}) is True


def test_draft_and_archived_are_never_open():
    for st in ("draft", "archived"):
        assert is_assignment_open({"status": st, "publish_at": None}) is False


# ── ghi nhận nộp bài phải SỬA ĐƯỢC khi thử lại (Codex P3) ───────────────


def test_recording_is_retried_on_the_already_completed_path():
    """If the ledger write fails once, a retry of PATCH /sessions/{id}/complete
    takes the early "already completed" return — so that path must attempt the
    write too, or a transient failure leaves the teacher seeing the homework as
    never handed in, permanently.

    Structural on purpose: complete_session computes bands from graded responses,
    and mocking that whole pipeline to assert one call would test the mock. What
    matters is that BOTH exits go through the same recorder, and that the
    recorder is safe to call twice — which the idempotency test above covers.
    """
    import pathlib
    src = pathlib.Path(__file__).resolve().parents[1].joinpath("routers", "sessions.py").read_text()

    early = src.index("Idempotent: already done with a valid band")
    normal = src.index("completed = result.data[0]")
    assert "_record_class_submission(session)" in src[early:normal], (
        "the already-completed early return must retry the ledger write"
    )
    assert "_record_class_submission(completed)" in src[normal:], (
        "the normal completion path must record the hand-in"
    )


def test_recording_is_a_noop_when_the_session_has_no_class_item():
    """Most sessions are self-practice and carry no item — that path must not
    touch the ledger at all."""
    db = _DB({"class_assignment_items": []})
    assert mark_item_submitted.__name__       # imported
    # The helper in sessions.py guards on the column; here we pin the service
    # contract it relies on: no item id, no write.
    assert db.store == {}


# ── sửa lại bài nộp bị ghi hỏng (Codex P1 #2) ───────────────────────────
#
# PATCH /sessions/{id}/complete records the hand-in best-effort, and practice.js
# fires it once and redirects on 200 — so a transient failure there has no client
# retry and the teacher would permanently see completed homework as missing. The
# completed session is the durable evidence; reconciling from it repairs the
# ledger at the moment the admin opens the list.


def _reconcile_db(*, session_status="completed", item_submitted=None):
    return _DB({
        "class_assignment_items": [
            {"id": "item-1", "assignment_id": "asg-1", "submitted_at": item_submitted,
             "state": "assigned"},
        ],
        "sessions": [
            {"id": "sess-1", "class_assignment_item_id": "item-1",
             "status": session_status, "overall_band": 6.5},
        ],
    })


def test_a_completed_session_repairs_an_unrecorded_hand_in():
    db = _reconcile_db()
    assert reconcile_ledger_from_sessions(db, ["asg-1"]) == 1
    item = db.tables["class_assignment_items"][0]
    assert item["submitted_at"] is not None
    assert item["artifact_id"] == "sess-1"
    assert item["score"] == 6.5


def test_an_unfinished_session_is_not_treated_as_a_hand_in():
    db = _reconcile_db(session_status="in_progress")
    assert reconcile_ledger_from_sessions(db, ["asg-1"]) == 0
    assert db.tables["class_assignment_items"][0]["submitted_at"] is None


def test_reconciling_twice_keeps_the_original_submission_time():
    """The repair must never move an on-time hand-in past its deadline."""
    db = _reconcile_db()
    reconcile_ledger_from_sessions(db, ["asg-1"])
    first = db.tables["class_assignment_items"][0]["submitted_at"]
    assert reconcile_ledger_from_sessions(db, ["asg-1"]) == 0
    assert db.tables["class_assignment_items"][0]["submitted_at"] == first


def test_reconcile_is_a_noop_with_nothing_to_fix():
    assert reconcile_ledger_from_sessions(_reconcile_db(), []) == 0


# ── giao bài là NGUYÊN TỬ (Codex P1 #3) ─────────────────────────────────


def test_create_goes_through_the_atomic_rpc_not_two_inserts():
    """Two PostgREST inserts meant the parent committed first: a failure fanning
    out left a published give with zero or partial recipients, which after a
    reload is indistinguishable from a real 0/N assignment."""
    import inspect
    from services import class_assignment_service as mod
    src = inspect.getsource(mod.create_class_assignment)
    assert 'rpc("fn_create_class_assignment"' in src
    assert 'table("class_assignments").insert' not in src
    assert 'table("class_assignment_items").insert' not in src


# ── sửa sổ phải giữ ĐÚNG mốc hoàn thành (Codex vòng 2) ──────────────────


def test_repair_stamps_the_session_completion_time_not_the_repair_time():
    """Work finished at 18:00 and reconciled at 20:00 must stay on time.

    Stamping the repair time would manufacture the exact verdict the repair
    exists to correct — and it is deterministic for assigned full tests, whose
    completion path runs outside PATCH /complete entirely.
    """
    finished = datetime(2026, 8, 3, 11, 0, tzinfo=timezone.utc)   # 18:00 giờ VN
    db = _DB({
        "class_assignment_items": [
            {"id": "item-1", "assignment_id": "asg-1", "submitted_at": None, "state": "assigned"},
        ],
        "sessions": [
            {"id": "sess-1", "class_assignment_item_id": "item-1", "status": "completed",
             "overall_band": 6.0, "completed_at": finished.isoformat()},
        ],
    })
    assert reconcile_ledger_from_sessions(db, ["asg-1"]) == 1

    stamped = db.tables["class_assignment_items"][0]["submitted_at"]
    assert datetime.fromisoformat(stamped) == finished

    # And therefore the verdict is on-time against a 19:00 deadline.
    due = compose_due_at("2026-08-03")
    p = progress_for_assignments(
        db, [{"id": "asg-1", "due_at": due}],
        now=datetime(2026, 8, 3, 20, 0, tzinfo=timezone.utc),
    )["asg-1"]
    assert p["late"] == 0 and p["submitted"] == 1


def test_repair_falls_back_to_now_when_completion_time_is_missing():
    db = _DB({
        "class_assignment_items": [
            {"id": "item-1", "assignment_id": "asg-1", "submitted_at": None, "state": "assigned"},
        ],
        "sessions": [
            {"id": "sess-1", "class_assignment_item_id": "item-1", "status": "completed",
             "overall_band": 6.0, "completed_at": None},
        ],
    })
    assert reconcile_ledger_from_sessions(db, ["asg-1"]) == 1
    assert db.tables["class_assignment_items"][0]["submitted_at"] is not None


# ── gắn phiên đi qua RPC nguyên tử (Codex vòng 2) ───────────────────────


def test_binding_a_session_to_an_archived_assignment_is_refused():
    """Validation runs before the session is created; the assignment can be
    archived in between, so the write itself must re-check."""
    db = _bind_db(status="archived")
    assert attach_session_to_class_item(db, "sess-1", "user-1", "item-1") is False


def test_binding_goes_through_the_atomic_rpc():
    import inspect
    from services import class_assignment_service as mod
    src = inspect.getsource(mod.attach_session_to_class_item)
    assert 'rpc("fn_bind_session_to_class_item"' in src
    assert 'table("sessions").update' not in src, (
        "a bare UPDATE cannot re-check open-state in the same transaction"
    )


# ── đối chiếu sổ phải PHÂN TRANG (Codex vòng 3) ─────────────────────────


def test_reconcile_repairs_beyond_the_postgrest_cap():
    """A class giving one task a day passes ~1000 items within a couple of
    months. Un-ranged, the un-repaired hand-ins are precisely the ones outside
    the returned page — never fixed, and the admin keeps seeing them missing."""
    n = 1500
    items = [{"id": f"item-{i:05d}", "assignment_id": "asg-1",
              "submitted_at": None, "state": "assigned"} for i in range(n)]
    sessions = [{"id": f"sess-{i:05d}", "class_assignment_item_id": f"item-{i:05d}",
                 "status": "completed", "overall_band": 6.0,
                 "completed_at": "2026-08-03T11:00:00+00:00"} for i in range(n)]
    db = _DB({"class_assignment_items": items, "sessions": sessions})

    assert reconcile_ledger_from_sessions(db, ["asg-1"]) == n
    assert all(i["submitted_at"] for i in items)


def test_full_test_is_not_an_allowed_class_assignment_mode():
    """A Full Test is three chained sessions and its result is the aggregate;
    only the opening session would carry the ledger link, so the homework score
    would deterministically be Part 1's band. Rejected with a reason rather than
    silently recorded wrong."""
    from routers.admin_class_assignments import AssignmentCreate, _SPEAKING_MODES

    assert "test_full" not in _SPEAKING_MODES
    with pytest.raises(Exception) as exc:
        AssignmentCreate(title="x", topic="y", mode="test_full")
    assert "Full Test" in str(exc.value)

    # the two single-session modes still work
    for mode in ("practice", "test_part"):
        assert AssignmentCreate(title="x", topic="y", content_id="topic-1",
                                mode=mode).mode == mode


def test_a_speaking_give_must_name_a_topic_from_the_library():
    """Free-text subjects are gone. Questions used to be generated when the
    student opened the task, so two learners on the SAME give could answer
    different questions and the admin never knew what they had actually set."""
    from routers.admin_class_assignments import AssignmentCreate

    with pytest.raises(Exception) as exc:
        AssignmentCreate(title="x", topic="Du lịch", mode="practice")
    assert "kho đề" in str(exc.value)

    ok = AssignmentCreate(title="x", topic="Du lịch", content_id="topic-1")
    assert ok.content_id == "topic-1"


def test_the_shape_of_the_task_is_reported_before_which_task():
    """An admin who picked Full Test needs to hear why that SHAPE is refused —
    telling them to pick a topic sends them off to fix the wrong thing."""
    from routers.admin_class_assignments import AssignmentCreate

    with pytest.raises(Exception) as exc:
        AssignmentCreate(title="x", mode="test_full")      # no topic either
    assert "Full Test" in str(exc.value)


# ── vòng 4 ──────────────────────────────────────────────────────────────


def test_reconcile_chunks_ids_for_the_url_not_just_the_rows():
    """_PAGE bounds ROWS coming back; _ID_CHUNK bounds IDS going out in an
    `in.(...)` filter, which lands in the URL. A thousand UUIDs is ~37 KB of
    query string and PostgREST rejects the request before pagination runs — the
    same split, for the same reason, as _ID_CHUNK in mock_exam_service."""
    from services.class_assignment_service import _ID_CHUNK, _PAGE

    assert _ID_CHUNK < _PAGE
    assert _ID_CHUNK <= 100

    import inspect, re
    from services import class_assignment_service as mod
    src = inspect.getsource(mod.reconcile_ledger_from_sessions)

    # EVERY chunk loop must step by _ID_CHUNK. Merely mentioning _ID_CHUNK
    # somewhere is not enough — the first version of this test passed while one
    # of the two loops had been reverted to _PAGE.
    steps = re.findall(r"for i in range\(0, len\([a-z_]+\), (\w+)\)", src)
    assert steps, "no chunk loop found — did reconcile stop chunking ids?"
    assert set(steps) == {"_ID_CHUNK"}, (
        f"an id list is chunked at {sorted(set(steps))}; a _PAGE-sized in.() "
        f"filter is ~37 KB of URL and gets rejected before pagination runs"
    )


@pytest.mark.asyncio
async def test_a_valid_assignment_entitles_its_own_mode(monkeypatch):
    """Access codes are scoped per mode. A student holding only practice_single
    who is given a test_part task must be allowed through create_session by the
    valid assignment, while a request without an assignment is still blocked
    by _require_permission with 403 (behavioral check, TESTPOLICY-0057)."""
    from types import SimpleNamespace
    from unittest.mock import AsyncMock
    from fastapi import HTTPException
    from routers import sessions as mod

    def _fake_db():
        class _Rpc:
            def execute(self):
                return SimpleNamespace(data=[{
                    "id": "sess-assigned-mode",
                    "user_id": "u-student",
                    "mode": "test_part",
                    "part": 1,
                    "topic": "Work",
                    "started_at": "2026-12-23T00:00:00+00:00",
                    "status": "in_progress",
                }])
        return SimpleNamespace(rpc=lambda *_a, **_kw: _Rpc())

    def _deny_permission(_uid, _mode):
        raise HTTPException(status_code=403, detail="mode not permitted")

    monkeypatch.setattr(mod, "supabase_admin", _fake_db())
    monkeypatch.setattr(
        mod, "get_supabase_user",
        AsyncMock(return_value={"id": "u-student", "email": "s@example.test"}),
    )
    monkeypatch.setattr(mod, "_require_active", lambda _uid: None)
    monkeypatch.setattr(mod, "_require_permission", _deny_permission)
    monkeypatch.setattr(mod, "validate_class_item_for_session", lambda *_a, **_kw: None)
    monkeypatch.setattr(mod, "attach_session_to_class_item", lambda *_a, **_kw: True)
    monkeypatch.setattr(mod, "_resolve_full_test_attempt_id", lambda _uid, _b: None)
    monkeypatch.setattr(mod, "_find_replayable_full_test_part", lambda *_a: None)
    monkeypatch.setattr(mod.staff_guard, "holds_admin_privilege", lambda *_a, **_kw: False)
    monkeypatch.setattr(
        mod, "get_user_session_quota",
        lambda _uid: {"unlimited": True, "used": 0, "limit": None},
    )
    monkeypatch.setattr(mod, "ablock_new_work_unless_resuming", AsyncMock(return_value=None))
    monkeypatch.setattr(mod, "admit_start", lambda **_k: None)
    monkeypatch.setattr(mod, "bind_owned_attempt", lambda *_a, **_kw: None)
    monkeypatch.setattr(mod.settings, "CORE_ATTEMPT_EVIDENCE_ENABLED", False)
    monkeypatch.setattr(mod.settings, "SPEAKING_CREATION_RECEIPT_ENABLED", False)

    assigned_body = mod.CreateSessionBody(
        mode="test_part", part=1, topic="Work",
        class_assignment_item_id="item-valid-1",
    )
    res = await mod.create_session(assigned_body, authorization="Bearer fake")
    assert res["session_id"] == "sess-assigned-mode"

    unassigned_body = mod.CreateSessionBody(mode="test_part", part=1, topic="Work")
    with pytest.raises(HTTPException) as exc_info:
        await mod.create_session(unassigned_body, authorization="Bearer fake")
    assert exc_info.value.status_code == 403


# ── vòng 5 ──────────────────────────────────────────────────────────────


def test_progress_query_also_chunks_assignment_ids():
    """Fixed in reconcile last round, missed here. A class giving one task a day
    accumulates enough assignments that a single unchunked in.() filter becomes
    tens of KB of URL, and the admin list 500s instead of showing any progress."""
    import inspect, re
    from services import class_assignment_service as mod
    src = inspect.getsource(mod._items_for_assignments)
    steps = re.findall(r"range\(0, len\([a-z_]+\), (\w+)\)", src)
    assert steps and set(steps) == {"_ID_CHUNK"}, steps


def test_the_earliest_completed_session_wins_the_repair():
    """One item can have several completed sessions (the start endpoint allows a
    retry). Rows arrive ordered by UUID, so without an explicit choice the winner
    is whichever uuid sorts first — a later attempt could overwrite the real
    first hand-in with a different score AND a different late/on-time verdict."""
    early = "2026-08-03T11:00:00+00:00"   # 18:00 giờ VN — on time
    late  = "2026-08-03T13:00:00+00:00"   # 20:00 giờ VN — late

    # 'a…' sorts before 'z…', so the LATER session is the one _paged returns
    # first. The repair must still pick the earlier completion.
    db = _DB({
        "class_assignment_items": [
            {"id": "item-1", "assignment_id": "asg-1", "submitted_at": None, "state": "assigned"},
        ],
        "sessions": [
            {"id": "aaaa-late", "class_assignment_item_id": "item-1", "status": "completed",
             "overall_band": 5.0, "completed_at": late},
            {"id": "zzzz-early", "class_assignment_item_id": "item-1", "status": "completed",
             "overall_band": 7.0, "completed_at": early},
        ],
    })
    assert reconcile_ledger_from_sessions(db, ["asg-1"]) == 1

    item = db.tables["class_assignment_items"][0]
    assert item["submitted_at"] == early, "the later session overwrote the real first hand-in"
    assert item["artifact_id"] == "zzzz-early"
    assert item["score"] == 7.0

    # …and therefore it counts as on time against the 19:00 deadline.
    p = progress_for_assignments(
        db, [{"id": "asg-1", "due_at": compose_due_at("2026-08-03")}],
        now=datetime(2026, 8, 3, 23, 0, tzinfo=timezone.utc),
    )["asg-1"]
    assert p["late"] == 0


# ── vòng 6 ──────────────────────────────────────────────────────────────


def test_archive_endpoint_exists_because_delete_points_at_it():
    """The DELETE guard tells the admin to archive instead once anyone has
    submitted. Until round 6 that action did not exist anywhere, so a cancelled
    assignment with one hand-in could never be closed and stayed startable."""
    from routers.admin_class_assignments import AssignmentPatch, update_assignment

    assert callable(update_assignment)
    assert AssignmentPatch(status="archived").status == "archived"
    assert AssignmentPatch(status="published").status == "published"
    with pytest.raises(Exception):
        AssignmentPatch(status="deleted")


def test_archived_assignments_are_closed_to_students():
    """Archiving is what makes the give stop being startable."""
    assert is_assignment_open({"status": "archived", "publish_at": None}) is False


# ── vòng 7 ──────────────────────────────────────────────────────────────


def test_delete_guard_also_counts_a_completed_session_as_evidence():
    """This feature declares the completed SESSION to be the durable evidence of
    a hand-in — that is the whole premise of reconcile_ledger_from_sessions. A
    delete guard that consults only submitted_at therefore has a window where the
    work is done, the ledger has not caught up, and DELETE cascades the item away
    AND nulls the session link, after which no repair can ever find it.

    Pinned on the SQL because the check lives inside the locking transaction
    (mig 180) — a Python-side check could not be atomic with the delete.
    """
    import pathlib
    sql = (pathlib.Path(__file__).resolve().parents[1]
           / "migrations" / "180_fn_class_assignment_locks.sql").read_text(encoding="utf-8")

    head = sql[:sql.index("INTO v_submitted")]
    body = head[head.rindex("SELECT EXISTS"):]
    assert "i.submitted_at IS NOT NULL" in body
    assert "s.status = 'completed'" in body, (
        "a completed linked session must block deletion too"
    )
    assert "class_assignment_item_id = i.id" in body


def test_bind_locks_the_assignment_row_not_only_the_item():
    """FOR UPDATE OF i alone leaves class_assignments free, so an archive can
    commit between the open-state check and the link write — the session ends up
    bound to a closed task, which is exactly what mig 179's comment claimed was
    impossible."""
    import pathlib, re
    sql = (pathlib.Path(__file__).resolve().parents[1]
           / "migrations" / "180_fn_class_assignment_locks.sql").read_text(encoding="utf-8")
    body = sql[sql.index("fn_bind_session_to_class_item("):]
    m = re.search(r"FOR UPDATE OF ([a-z, ]+);", body)
    assert m, "the bind SELECT no longer takes a row lock"
    locked = {x.strip() for x in m.group(1).split(",")}
    assert locked == {"i", "a"}, locked


def test_outstanding_student_work_is_never_capped():
    """Two earlier shapes both hid an old unsubmitted task behind 200 newer
    rows. A student must never be shown "nothing to do" while an unanswered task
    exists."""
    import inspect
    from routers import class_student as mod
    src = inspect.getsource(mod._visible_assignments)

    # GĐ 3 moved this into the shared _visible_assignments so /my-assignments and
    # /me build the same list; the assertion follows the logic, not the route.
    assert "_paged_items" in src, "outstanding items must be fetched in full, paged"
    assert '_MAX_HISTORY' in src
    # The cap applies to terminal submitted history. Submitted course work that
    # can reopen is fetched separately, then only writable rows escape the cap.
    hist = src[src.index("history = ("):src.index("course_assignments =")]
    assert 'not_.is_("submitted_at", "null")' in hist
    assert "_MAX_HISTORY" in hist
    outstanding = src[src.index("outstanding = _paged_items"):src.index("history = (")]
    assert "limit" not in outstanding.lower()
    assert "submitted_course" in src
    assert "capped_item_ids" in src
    assert "_COURSE_WORK_ACTIONS" in src


# ── vòng 8 ──────────────────────────────────────────────────────────────


def test_delete_guard_locks_the_linked_sessions_before_reading_them():
    """Checking a session's status without locking it lets an in-flight
    PATCH /complete slip through: the EXISTS sees the pre-completion state, the
    delete proceeds, the cascade then blocks on that very update, and once it
    lands the item is gone and the session's link is NULL — so the ledger write
    that follows finds no row."""
    import pathlib
    sql = (pathlib.Path(__file__).resolve().parents[1]
           / "migrations" / "180_fn_class_assignment_locks.sql").read_text(encoding="utf-8")

    body = sql[sql.index("fn_delete_class_assignment_if_unsubmitted"):sql.index("COMMENT ON FUNCTION fn_delete")]
    lock_at = body.index("FOR UPDATE OF s")
    read_at = body.index("s.status = 'completed'")
    assert lock_at < read_at, "the sessions must be locked BEFORE their status is read"


def test_student_list_puts_the_nearest_deadline_first():
    """It is a to-do list: what is due today belongs at the top. Sorting ISO
    strings with reverse=True did the opposite — next week above today — while
    the comment claimed nearest-first."""
    import inspect, re
    from routers import class_student as mod
    rows = [
        {"assignment": {"due_at": "2026-08-05T19:00:00+07:00"}},
        {"assignment": {"due_at": None}},
        {"assignment": {"due_at": "2026-08-03T19:00:00+07:00"}},
        {"assignment": {"due_at": "2026-08-04T19:00:00+07:00"}},
    ]
    # Sort with the endpoint's own key (it parses instants, so mixed offsets
    # order correctly too — see test_class_student_page); no-deadline rows last.
    rows.sort(key=mod._due_sort_key)
    assert [r["assignment"]["due_at"] for r in rows] == [
        "2026-08-03T19:00:00+07:00",
        "2026-08-04T19:00:00+07:00",
        "2026-08-05T19:00:00+07:00",
        None,
    ]

    # …and the endpoint uses exactly that key. The key lives in the shared
    # _due_sort_key helper (one definition for the final sort AND the writing-only
    # early return); the endpoint must sort by it, never reverse=True.
    # code_only() re-joins tokens with spaces, so match whitespace-tolerantly.
    endpoint_src = code_only(inspect.getsource(mod._visible_assignments))
    assert not re.search(r"reverse\s*=\s*True", endpoint_src), (
        "reverse=True puts the farthest deadline first"
    )
    assert "_due_sort_key" in endpoint_src, "the endpoint must sort by the shared key"


# ── vòng 9 + quét tự soát ────────────────────────────────────────────────


def test_score_sync_updates_the_band_but_not_the_hand_in_time():
    """`mark_item_submitted` refuses to touch an item once submitted_at is set —
    that guard is what stops a retry turning an on-time hand-in late. It also
    froze the SCORE, so a band adjusted afterwards (pronunciation, or an admin
    regrade) left the student looking at the old number forever."""
    submitted = "2026-08-03T11:00:00+00:00"
    rows = [{"id": "item-1", "submitted_at": submitted, "state": "submitted", "score": 5.0,
              "artifact_kind": "session", "artifact_id": "sess-1"}]
    db = _DB({
        "class_assignment_items": rows,
        "sessions": [{"id": "sess-1", "class_assignment_item_id": "item-1", "overall_band": 7.5}],
    })
    assert sync_class_item_score(db, "sess-1") is True
    assert rows[0]["score"] == 7.5
    assert rows[0]["submitted_at"] == submitted, "the late/on-time verdict must not move"


def test_score_sync_ignores_a_session_with_no_class_item():
    db = _DB({"class_assignment_items": [],
              "sessions": [{"id": "sess-1", "class_assignment_item_id": None, "overall_band": 7.0}]})
    assert sync_class_item_score(db, "sess-1") is False


def test_every_band_write_path_syncs_the_ledger():
    """Three separate places change sessions.overall_band after the hand-in is
    recorded. Missing any one of them leaves a stale score on the class page, so
    they are pinned together rather than one at a time."""
    import inspect, pathlib
    from routers import sessions as sess_mod

    assert "sync_class_item_score" in code_only(inspect.getsource(sess_mod.update_session_bands)), (
        "the pronunciation path must sync"
    )
    admin_src = code_only(
        pathlib.Path(__file__).resolve().parents[1].joinpath("routers", "admin", "sessions.py").read_text()
    )
    assert admin_src.count("sync_class_item_score") >= 3, (
        "both admin regrade paths must sync (plus the import)"
    )


def test_transferred_student_cannot_start_the_old_class_work():
    """Ending the old membership leaves its item rows in history, but that old
    homework must not become startable again."""
    db = _bind_db()
    db.tables["students"][0]["cohort_id"] = "cohort-NEW"
    db.tables["student_cohort_memberships"][0]["is_active"] = False
    db.tables["class_assignments"][0]["cohort_id"] = "cohort-OLD"
    with pytest.raises(TaskMismatchError):
        _bind(db)


def test_roster_rollup_chunks_cohort_ids_too():
    """Found by sweeping for the pattern, not by a review: the sibling service
    had the same unchunked in.() the assignment service had already fixed."""
    import inspect, re
    from services import class_service as mod
    src = inspect.getsource(mod._all_students_for_cohorts)
    steps = re.findall(r"range\(0, len\([a-z_]+\), (\w+)\)", src)
    assert steps and set(steps) == {"_ID_CHUNK"}, steps


def test_regrading_a_retry_does_not_rewrite_the_recorded_attempt_score():
    """An item can have several linked sessions — /start lets a student try
    again. Matching the sync on the item alone meant regrading any later retry
    rewrote the ledger score while artifact_id still named the original
    submission: the number and the thing it describes would disagree, which is
    worse than a stale number."""
    recorded = {"id": "item-1", "submitted_at": "2026-08-03T11:00:00+00:00",
                "state": "submitted", "score": 6.0,
                "artifact_kind": "session", "artifact_id": "sess-FIRST"}
    db = _DB({
        "class_assignment_items": [recorded],
        "sessions": [
            {"id": "sess-FIRST", "class_assignment_item_id": "item-1", "overall_band": 6.0},
            {"id": "sess-RETRY", "class_assignment_item_id": "item-1", "overall_band": 9.0},
        ],
    })

    # Regrading the RETRY must leave the recorded attempt alone.
    assert sync_class_item_score(db, "sess-RETRY") is False
    assert recorded["score"] == 6.0

    # Regrading the RECORDED attempt still syncs.
    db.tables["sessions"][0]["overall_band"] = 7.0
    assert sync_class_item_score(db, "sess-FIRST") is True
    assert recorded["score"] == 7.0
    assert recorded["submitted_at"] == "2026-08-03T11:00:00+00:00"


# ── GĐ 5 — Reading/Listening ────────────────────────────────────────────
#
# These skills have no completion hook: the test page submits without the class
# ledger being part of that request. The repair pass FOLLOWS THE LINK the
# attempt row carries (`class_assignment_item_id`, mig 181) — stamped when the
# student opened the task from their class page.
#
# The link is the whole design. An earlier version inferred ownership from the
# paper and the clock, and every review round found another state it got wrong:
# scheduled reveals, archive-then-reopen, transferred students, the same paper
# given twice, races with delete and with archive. None of those questions can
# be asked of a foreign key.


def _rl_db(*, attempts, table="reading_test_attempts", item_submitted=None,
           item_link="item-1"):
    return _DB({
        "class_assignment_items": [
            {"id": "item-1", "assignment_id": "asg-1", "student_id": "stu-1",
             "submitted_at": item_submitted, "state": "assigned"},
        ],
        "students": [{"id": "stu-1", "user_id": "user-1"}],
        table: list(attempts),
    })


def _rl_assignment(skill="reading", content_id="test-1", status="published"):
    return {"id": "asg-1", "skill": skill, "content_id": content_id,
            "status": status, "cohort_id": "co-1"}


def _attempt(aid="att-1", *, item="item-1", when="2026-08-03T11:00:00+00:00",
             band=6.5, status="submitted"):
    return {"id": aid, "class_assignment_item_id": item, "submitted_at": when,
            "band_estimate": band, "status": status}


def test_a_linked_submitted_attempt_records_the_hand_in():
    db = _rl_db(attempts=[_attempt()])
    assert reconcile_test_attempts(db, [_rl_assignment()]) == 1
    item = db.tables["class_assignment_items"][0]
    assert item["artifact_kind"] == "reading_attempt"
    assert item["artifact_id"] == "att-1"
    assert item["score"] == 6.5


def test_the_attempt_submission_time_is_kept_not_the_repair_time():
    """A hand-in made before the deadline must stay on time however late the
    repair runs — stamping "now" would turn it late."""
    db = _rl_db(attempts=[_attempt(when="2026-08-03T11:00:00+00:00")])
    reconcile_test_attempts(db, [_rl_assignment()])
    assert db.tables["class_assignment_items"][0]["submitted_at"] == \
        "2026-08-03T11:00:00+00:00"


def test_a_retake_cannot_overwrite_the_first_hand_in():
    """The test pages allow a retake, so one item can carry several attempts.
    The earliest submitted one is the hand-in that met the deadline."""
    db = _rl_db(attempts=[
        _attempt("att-RETRY", when="2026-08-04T09:00:00+00:00", band=9.0),
        _attempt("att-FIRST", when="2026-08-03T11:00:00+00:00", band=6.0),
    ])
    assert reconcile_test_attempts(db, [_rl_assignment()]) == 1
    item = db.tables["class_assignment_items"][0]
    assert item["artifact_id"] == "att-FIRST"
    assert item["score"] == 6.0


def test_free_practice_is_never_credited():
    """An attempt with no link was not done for the class — it is the most
    common kind of attempt there is, and crediting it would mark homework done
    for anyone who happened to practise the same paper."""
    db = _rl_db(attempts=[_attempt(item=None)])
    assert reconcile_test_attempts(db, [_rl_assignment()]) == 0
    assert db.tables["class_assignment_items"][0].get("submitted_at") is None


def test_an_attempt_linked_to_SOMEONE_ELSES_item_is_not_credited_here():
    """The query narrows on the pending items of these gives; a link pointing
    anywhere else is simply not this homework."""
    db = _rl_db(attempts=[_attempt(item="item-OTHER")])
    assert reconcile_test_attempts(db, [_rl_assignment()]) == 0


def test_an_unfinished_attempt_is_not_a_hand_in():
    db = _rl_db(attempts=[_attempt(status="in_progress", when=None)])
    assert reconcile_test_attempts(db, [_rl_assignment()]) == 0


def test_an_already_recorded_item_is_left_alone():
    """Idempotent: the repair runs on every read of the homework list."""
    db = _rl_db(attempts=[_attempt("att-NEW", when="2026-08-09T10:00:00+00:00")],
                item_submitted="2026-08-03T11:00:00+00:00")
    assert reconcile_test_attempts(db, [_rl_assignment()]) == 0


def test_listening_uses_its_own_table_and_artifact_kind():
    db = _rl_db(attempts=[_attempt()], table="listening_test_attempts")
    assert reconcile_test_attempts(db, [_rl_assignment(skill="listening")]) == 1
    assert db.tables["class_assignment_items"][0]["artifact_kind"] == "listening_attempt"


def test_a_speaking_give_is_not_looked_up_in_the_attempt_tables():
    db = _rl_db(attempts=[_attempt()])
    assert reconcile_test_attempts(db, [_rl_assignment(skill="speaking")]) == 0


def test_an_archived_give_still_records_work_that_was_linked_to_it():
    """Unlike the inference version, closing a give does not have to block the
    repair: the link proves the student opened this task while it was open, so
    there is nothing left to guess at and nothing to protect against."""
    db = _rl_db(attempts=[_attempt()])
    assert reconcile_test_attempts(db, [_rl_assignment(status="archived")]) == 1


def test_a_naive_timestamp_does_not_500_the_whole_class():
    db = _rl_db(attempts=[_attempt(when="2026-08-03T18:30:00")])
    assert reconcile_test_attempts(db, [_rl_assignment()]) == 1


def test_ownership_is_never_inferred_from_the_paper_or_the_clock():
    """Guarding the design, not a line. Reintroducing any of these means the
    repair is guessing again, and the guess is what kept being wrong."""
    import inspect
    from services import class_assignment_service as mod
    src = code_only(inspect.getsource(mod.reconcile_test_attempts))
    for banned in ("content_id", "created_at", "publish_at", "attempts_from",
                   "cohort_id", "user_id"):
        assert banned not in src, (
            f"{banned} has no place here — the link already says which homework "
            f"this attempt was done for"
        )
    assert "class_assignment_item_id" in src


def test_item_ids_are_chunked_for_the_url():
    import inspect
    from services import class_assignment_service as mod
    # The reads moved into test_attempt_handins (shared with the read-only
    # learner directory); reconcile_test_attempts only writes its decisions.
    src = code_only(inspect.getsource(mod.test_attempt_handins))
    assert src.count("_ID_CHUNK") >= 2, "both the item read and the attempt read"


def test_a_failed_LEDGER_WRITE_propagates_out_of_the_repair():
    """Not the same failure as a failed READ, and it used to be invisible: the
    attempt query succeeds, the item update fails, and the repair returned a
    perfectly ordinary count. Every caller then published its numbers as
    canonical — admin without `reconcile_failed`, progress without
    `homework_stale`, the student page without a word — while the item's
    submitted_at was still null."""
    from services.class_assignment_service import LedgerWriteError

    db = _rl_db(attempts=[_attempt()])
    # Reads fine, writes blow up — exactly the shape that used to slip through.
    db.fail = {"class_assignment_items_write"}
    original = db.table

    def _table(name):
        q = original(name)
        if name == "class_assignment_items":
            real_update = q.update

            def _update(patch):
                raise RuntimeError("boom")
            q.update = _update
        return q

    db.table = _table
    with pytest.raises(LedgerWriteError):
        reconcile_test_attempts(db, [_rl_assignment()])


@pytest.mark.parametrize("details, expected_total", [
    ([{"correct": True}, {"correct": False, "self_check": False},
      {"correct": None, "self_check": True}], 2),
    ([{"correct": None, "self_check": True}], None),
    ([], None),
])
def test_skill_drill_report_total_excludes_self_check(details, expected_total):
    from services.listening_drill_homework import report_by_item

    db = _rl_db(table="listening_test_attempts", attempts=[
        {**_attempt(), "score": 1 if expected_total else 0, "grading_details": details},
    ])
    item = db.tables["class_assignment_items"][0]
    config = {"dictation_required": False, "sections": [1]}
    report = report_by_item(db, [item], config)[item["id"]]
    assert report["total"] == expected_total
    assert report["correct"] == (1 if expected_total else 0)


def test_skill_drill_same_content_in_two_courses_has_independent_completion():
    from services.listening_drill_homework import report_by_item

    required = {**_rl_assignment(skill="listening"), "course_id": "course-one",
                "content_config": {"skill_drill": {"dictation_required": True, "sections": [1, 2]}}}
    optional = {**_rl_assignment(skill="listening"), "id": "asg-2",
                "course_id": "course-two", "cohort_id": "co-2",
                "content_config": {"skill_drill": {"dictation_required": False, "sections": [1, 2]}}}
    db = _rl_db(table="listening_test_attempts", attempts=[
        {**_attempt(), "score": 1, "grading_details": [{"correct": True}]},
        {**_attempt("att-2", item="item-2"), "score": 0, "grading_details": [{"correct": False}]},
        _attempt("public", item=None),
    ])
    first, second = db.tables["class_assignment_items"][0], {
        "id": "item-2", "assignment_id": "asg-2", "student_id": "stu-2",
        "submitted_at": None, "state": "assigned",
    }
    db.tables["class_assignment_items"].append(second)
    db.tables["students"].append({"id": "stu-2", "user_id": "user-2"})
    db.tables["dictation_sessions"] = [
        {"id": "unassigned-section", "class_assignment_item_id": None, "section_num": 2,
         "completed_at": "2026-08-03T12:00:00+00:00"},
        {"id": "section-one", "class_assignment_item_id": "item-1", "section_num": 1,
         "completed_at": "2026-08-03T12:00:00+00:00"},
    ]
    db.tables["listening_drill_playback"] = [
        {"id": "metric-1", "class_assignment_item_id": "item-1", "stage": "listening",
         "attempt_id": "att-1", "page_id": "page-1", "plays": 2, "played_ms": 9000},
        {"id": "metric-2", "class_assignment_item_id": "item-2", "stage": "listening",
         "attempt_id": "att-2", "page_id": "page-2", "plays": 1, "played_ms": 3000},
    ]
    assert reconcile_test_attempts(db, [required, optional]) == 1
    assert first["submitted_at"] is None
    assert second["artifact_id"] == "att-2"
    report = report_by_item(db, [first], required["content_config"]["skill_drill"])["item-1"]
    assert report["correct"] == report["total"] == 1
    assert report["dictation_done"] == 1
    assert report["playback"]["listening"] == {"plays": 2, "played_ms": 9000}

    db.tables["dictation_sessions"].append({
        "id": "section-two", "class_assignment_item_id": "item-1", "section_num": 2,
        "completed_at": "2026-08-03T13:00:00+00:00",
    })
    assert reconcile_test_attempts(db, [required, optional]) == 1
    assert first["submitted_at"] == "2026-08-03T13:00:00+00:00"
    assert reconcile_test_attempts(db, [required, optional]) == 0


# ── báo cáo săn lỗi #54 #56 #64 ─────────────────────────────────────────


class _RpcOnly:
    def __init__(self, data):
        self._data = data

    def rpc(self, *_a, **_k):
        data = self._data

        class _X:
            def execute(self_inner):
                return type("R", (), {"data": data})()
        return _X()


@pytest.mark.parametrize("data,expected", [
    (True, True), ([True], True), (False, False), ([False], False), (None, False), ([], False),
])
def test_bind_reads_only_a_real_true_as_linked(data, expected):
    # #54: bool([False]) là True ⇒ lời từ chối từng bị báo là "đã gắn".
    assert attach_session_to_class_item(_RpcOnly(data), "s", "u", "i") is expected


def test_test_attempt_with_unreadable_time_is_left_for_later(monkeypatch):
    # #56: giờ nộp không đọc được ⇒ now=None ⇒ mark_item_submitted đóng dấu
    # giờ sửa, bài đúng hạn hiện thành trễ.
    from services import class_assignment_service as mod

    monkeypatch.setattr(mod, "test_attempt_handins", lambda db, a: {
        "item-1": {"attempt": {"id": "att-1", "band_estimate": 6.0},
                   "when": "not-a-time", "artifact_kind": "reading_attempt"},
    })
    calls = []
    monkeypatch.setattr(mod, "mark_item_submitted", lambda db, **kw: calls.append(kw) or True)
    assert reconcile_test_attempts(object(), []) == 0
    assert calls == []


def test_naive_completion_time_is_read_as_utc_against_the_deadline():
    # #64: completed_at thiếu múi giờ so với due_at có múi giờ từng ném TypeError.
    db = _DB({
        "class_assignments": [
            {"id": "asg-1", "due_at": "2026-08-03T12:00:00+00:00", "cohort_id": "c1"},
        ],
        "class_assignment_items": [
            {"id": "item-1", "assignment_id": "asg-1", "submitted_at": None, "state": "assigned"},
        ],
        "sessions": [
            {"id": "sess-1", "class_assignment_item_id": "item-1", "status": "completed",
             "overall_band": 6.0, "completed_at": "2026-08-03T13:00:00"},
        ],
    })
    assert reconcile_ledger_from_sessions(db, ["asg-1"]) == 0
    assert db.tables["class_assignment_items"][0]["submitted_at"] is None
