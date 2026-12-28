"""E1 — backfill_cohort_writing_assignments: late joiners get the cohort's
still-open writing gives, idempotently.

Fan-out snapshots the roster at give-time (services/cohort_assignment_service.py
fan_out_assignment), so a student who joins a class LATER has no
writing_assignments row for gives already made. backfill_cohort_writing_assignments
reconciles that on enroll. These tests exercise the helper directly against a
tiny filtering fake so the contract is pinned independent of the HTTP path.
"""

from __future__ import annotations

from datetime import date, datetime, timedelta, timezone

import pytest

from services.cohort_assignment_service import (
    _deadline_is_open,
    backfill_cohort_writing_assignments,
    parse_deadline,
)


class _R:
    def __init__(self, data): self.data = data


class _Q:
    def __init__(self, table, sb):
        self.table = table; self.sb = sb
        self._f = []; self._op = "select"; self._payload = None
        self._range = None

    def select(self, *a, **k): self._op = "select"; return self
    def insert(self, p): self._op = "insert"; self._payload = p; return self
    def eq(self, c, v): self._f.append((c, v)); return self
    def limit(self, *a, **k): return self
    def order(self, *a, **k): return self
    def range(self, start, end): self._range = (start, end); return self

    def _match(self, row):
        return all(str(row.get(c)) == str(v) for c, v in self._f)

    def execute(self):
        rows = self.sb.store.setdefault(self.table, [])
        if self._op == "insert":
            items = self._payload if isinstance(self._payload, list) else [self._payload]
            created = [dict(it, id=f"new-{len(rows) + i}") for i, it in enumerate(items)]
            rows.extend(created)
            return _R([dict(r) for r in created])
        matched = [dict(r) for r in rows if self._match(r)]
        if self._range is not None:
            start, end = self._range
            cap = self.sb.page_cap
            # PostgREST serves at most `cap` rows per page even when the
            # requested .range() span is wider; emulate that so pagination is
            # actually exercised.
            end = min(end, start + cap - 1)
            matched = matched[start:end + 1]
        return _R(matched)


class _FakeSB:
    def __init__(self, store, page_cap=1000):
        self.store = store; self.page_cap = page_cap
    def table(self, name): return _Q(name, self)


COHORT = "c-700"
NEW = "s-new"
OLD = "s-old"


def _give(**over):
    base = {
        "prompt_id": "p-1", "student_id": OLD, "cohort_id": COHORT,
        "assignment_group_id": "g-1", "name": "Buổi 1", "allow_soft_check": False,
        "assigned_by": "gv-a", "deadline": None, "instructions": "x",
        "is_timed": False, "time_limit_minutes": None, "analysis_level": 3,
        "grading_tier": "standard", "status": "pending",
    }
    base.update(over)
    return base


def test_backfills_open_give_and_copies_template():
    store = {"writing_assignments": [_give(name="Buổi 1", instructions="Viết đoạn")]}
    db = _FakeSB(store)
    res = backfill_cohort_writing_assignments(db, student_id=NEW, cohort_id=COHORT)
    assert res["created_count"] == 1
    mine = [w for w in store["writing_assignments"] if w["student_id"] == NEW]
    assert len(mine) == 1
    row = mine[0]
    assert row["prompt_id"] == "p-1"
    assert row["name"] == "Buổi 1" and row["instructions"] == "Viết đoạn"
    assert row["assignment_group_id"] == "g-1"
    assert row["status"] == "pending"


def test_idempotent_second_run_creates_nothing():
    store = {"writing_assignments": [_give()]}
    db = _FakeSB(store)
    first = backfill_cohort_writing_assignments(db, student_id=NEW, cohort_id=COHORT)
    second = backfill_cohort_writing_assignments(db, student_id=NEW, cohort_id=COHORT)
    assert first["created_count"] == 1
    assert second["created_count"] == 0
    assert len([w for w in store["writing_assignments"] if w["student_id"] == NEW]) == 1


def test_skips_overdue_give():
    store = {"writing_assignments": [_give(deadline="2000-01-01T00:00:00+00:00")]}
    db = _FakeSB(store)
    res = backfill_cohort_writing_assignments(db, student_id=NEW, cohort_id=COHORT)
    assert res["created_count"] == 0


def test_future_deadline_is_open():
    store = {"writing_assignments": [_give(deadline="2999-01-01T00:00:00+00:00")]}
    db = _FakeSB(store)
    res = backfill_cohort_writing_assignments(db, student_id=NEW, cohort_id=COHORT)
    assert res["created_count"] == 1


def test_multiple_prompts_one_row_each():
    store = {"writing_assignments": [
        _give(prompt_id="p-1"), _give(prompt_id="p-2"),
        _give(prompt_id="p-1", student_id="s-other"),   # another classmate, same give
    ]}
    db = _FakeSB(store)
    res = backfill_cohort_writing_assignments(db, student_id=NEW, cohort_id=COHORT)
    assert res["created_count"] == 2                     # one per distinct prompt
    prompts = {w["prompt_id"] for w in store["writing_assignments"]
               if w["student_id"] == NEW}
    assert prompts == {"p-1", "p-2"}


def test_no_gives_in_cohort_is_noop():
    db = _FakeSB({"writing_assignments": []})
    res = backfill_cohort_writing_assignments(db, student_id=NEW, cohort_id=COHORT)
    assert res == {"created_count": 0, "assignment_ids": []}


def test_open_give_beyond_first_page_is_still_backfilled():
    """Capped-response guard: the cohort's assignment history fills a full
    PostgREST page (1000 per-student rows) of already-closed gives, and the only
    OPEN give sits on page 2. A bare single .execute() would read only the first
    page and miss it, leaving the late joiner with no homework. Pagination must
    surface it."""
    # 1000 overdue filler rows (one full page) + 1 open give beyond the page.
    filler = [
        _give(prompt_id=f"old-{i}", assignment_group_id=f"g-old-{i}",
              deadline="2000-01-01T00:00:00+00:00")
        for i in range(1000)
    ]
    open_give = _give(prompt_id="p-open", assignment_group_id="g-open",
                      deadline="2999-01-01T00:00:00+00:00")
    store = {"writing_assignments": filler + [open_give]}
    db = _FakeSB(store, page_cap=1000)
    res = backfill_cohort_writing_assignments(db, student_id=NEW, cohort_id=COHORT)
    assert res["created_count"] == 1
    mine = [w for w in store["writing_assignments"] if w["student_id"] == NEW]
    assert [w["prompt_id"] for w in mine] == ["p-open"]


# ── deadlines are compared as instants, never as ISO strings ───────────────
#
# The cases marked (string-wrong) are ones where STRING order disagrees with
# TIME order, so a lexicographic compare against now.isoformat() gets them wrong;
# the rest pin the date-only / naive / equal-instant rules.

NOW_UTC = datetime(2026, 10, 25, 2, 0, tzinfo=timezone.utc)


@pytest.mark.parametrize("raw, expected", [
    ("2026-10-25T02:00:00Z",       datetime(2026, 10, 25, 2, 0, tzinfo=timezone.utc)),
    ("2026-10-25T02:00:00+00:00",  datetime(2026, 10, 25, 2, 0, tzinfo=timezone.utc)),
    ("2026-10-25T09:00:00+07:00",  datetime(2026, 10, 25, 2, 0, tzinfo=timezone.utc)),
    ("2026-10-25T02:00:00",        datetime(2026, 10, 25, 2, 0, tzinfo=timezone.utc)),  # naive = UTC
    ("2026-10-25",                 datetime(2026, 10, 25, 0, 0, tzinfo=timezone.utc)),  # date-only
    (date(2026, 10, 25),           datetime(2026, 10, 25, 0, 0, tzinfo=timezone.utc)),
    (datetime(2026, 10, 25, 2, 0), datetime(2026, 10, 25, 2, 0, tzinfo=timezone.utc)),
    (None, None),
    ("", None),
])
def test_parse_deadline_normalises_every_shape_to_aware_utc(raw, expected):
    got = parse_deadline(raw)
    assert got == expected
    if got is not None:
        assert got.utcoffset() == timedelta(0)


def test_parse_deadline_rejects_garbage_so_callers_pick_a_policy():
    with pytest.raises(ValueError):
        parse_deadline("next friday")


@pytest.mark.parametrize("deadline, is_open", [
    # (string-wrong) 08:00+07:00 == 01:00Z — an hour BEFORE now, though
    # "08" > "02" as text.
    ("2026-10-25T08:00:00+07:00", False),
    # (string-wrong) 23:00-05:00 on the 24th == 04:00Z on the 25th — still
    # open, though "2026-10-24" < "2026-10-25" as text.
    ("2026-10-24T23:00:00-05:00", True),
    # Same instant spelled two ways: open (deadline == now still accepts).
    ("2026-10-25T09:00:00+07:00", True),
    # Date-only = midnight UTC of that day, already behind now.
    ("2026-10-25", False),
    ("2026-10-26", True),
    # Naive value is UTC.
    ("2026-10-25T03:00:00", True),
    (None, True),
])
def test_deadline_is_open_compares_instants_across_offsets(deadline, is_open):
    assert _deadline_is_open(deadline, NOW_UTC) is is_open


def test_deadline_is_open_accepts_a_non_utc_now():
    now_vn = NOW_UTC.astimezone(timezone(timedelta(hours=7)))   # 09:00+07:00
    assert _deadline_is_open("2026-10-25T08:00:00+07:00", now_vn) is False
    assert _deadline_is_open("2026-10-25T03:00:00+00:00", now_vn) is True


def test_z_suffix_is_compared_as_utc_not_as_a_character():
    """(string-wrong) 'Z' sorts after '.', so "02:00:00Z" >= "02:00:00.5+00:00"
    as text, yet the deadline passed half a second ago."""
    now = NOW_UTC.replace(microsecond=500000)
    assert "2026-10-25T02:00:00Z" >= now.isoformat()
    assert _deadline_is_open("2026-10-25T02:00:00Z", now) is False


def test_malformed_deadline_fails_open(caplog):
    with caplog.at_level("WARNING"):
        assert _deadline_is_open("not-a-date", NOW_UTC, row_ref="g-1") is True
    assert "g-1" in caplog.text and "not-a-date" not in caplog.text


def test_backfill_uses_instant_order_for_mixed_offset_deadlines():
    """End to end through the backfill: the +07:00 give closed an hour ago must
    NOT be copied, the -05:00 give still open must be — the exact opposite of
    what a string compare against now.isoformat() decides."""
    store = {"writing_assignments": [
        _give(prompt_id="p-closed", assignment_group_id="g-closed",
              deadline="2026-10-25T08:00:00+07:00"),
        _give(prompt_id="p-open", assignment_group_id="g-open",
              deadline="2026-10-24T23:00:00-05:00"),
    ]}
    db = _FakeSB(store)
    res = backfill_cohort_writing_assignments(
        db, student_id=NEW, cohort_id=COHORT, now=NOW_UTC)
    assert res["created_count"] == 1
    mine = [w["prompt_id"] for w in store["writing_assignments"] if w["student_id"] == NEW]
    assert mine == ["p-open"]


# ── one learner's own deadline is not the class's ──────────────────────────

PAST, SOON, LATE = "2026-10-20T12:00:00+00:00", "2026-10-28T12:00:00+00:00", "2026-11-15T12:00:00+00:00"


def _class_of(deadlines, **over):
    return [_give(student_id=f"s-{i}", deadline=d, **over) for i, d in enumerate(deadlines)]


def _joiner_deadlines(rows):
    store = {"writing_assignments": rows}
    backfill_cohort_writing_assignments(
        _FakeSB(store), student_id=NEW, cohort_id=COHORT, now=NOW_UTC)
    return [w["deadline"] for w in store["writing_assignments"] if w["student_id"] == NEW]


@pytest.mark.parametrize("deadlines, expected", [
    ([PAST] * 9 + [LATE], []),
    ([PAST] * 9 + [None], []),
    ([SOON] * 9 + [LATE], [SOON]),
    ([SOON] * 9 + [PAST], [SOON]),
    ([None] * 9 + [PAST], [None]),
    # Tie: the earlier deadline is the class's.
    ([PAST, LATE], []),
    ([SOON, LATE], [SOON]),
    ([SOON, None], [SOON]),
    # One learner left on the give: nothing to compare with.
    ([LATE], [LATE]),
])
@pytest.mark.parametrize("reverse", [False, True])
def test_late_joiner_gets_the_deadline_the_class_shares(deadlines, expected, reverse):
    rows = _class_of(list(reversed(deadlines)) if reverse else deadlines)
    assert _joiner_deadlines(rows) == expected


def test_one_instant_written_two_ways_is_one_deadline():
    same = ["2026-10-28T12:00:00+00:00", "2026-10-28T19:00:00+07:00", "2026-10-28T12:00:00Z"]
    [got] = _joiner_deadlines(_class_of([LATE, LATE, *same]))
    assert parse_deadline(got) == parse_deadline(SOON)


def test_each_prompt_of_a_give_is_judged_on_its_own():
    rows = _class_of([PAST, PAST, LATE], prompt_id="p-1") + _class_of([SOON, SOON, LATE], prompt_id="p-2")
    assert _joiner_deadlines(rows) == [SOON]


def test_malformed_class_deadline_still_fails_open():
    assert _joiner_deadlines(_class_of(["not-a-date"] * 2 + [PAST])) == ["not-a-date"]


def test_ungrouped_legacy_rows_keep_the_any_open_rule():
    assert _joiner_deadlines(_class_of([PAST, PAST, SOON], assignment_group_id=None)) == [SOON]


# ── CLASS-LATE-JOINER-BACKFILL-1 (D-294): unified Writing + class ledger ─────


class _UnifiedBackfillSB(_FakeSB):
    def __init__(self, store, *, fail_rpc=False, page_cap=1000):
        super().__init__(store, page_cap=page_cap)
        self.fail_rpc = fail_rpc
        self.rpc_calls: list[tuple[str, dict]] = []
        self.select_counts: dict[str, int] = {}

    def table(self, name):
        self.select_counts[name] = self.select_counts.get(name, 0) + 1
        return super().table(name)

    def rpc(self, name, params):
        self.rpc_calls.append((name, dict(params)))
        if self.fail_rpc and name == "fn_backfill_assignment_items":
            raise RuntimeError("fn_backfill_assignment_items simulated outage")

        if name == "fn_add_student_cohort_membership":
            sid = str(params["p_student_id"])
            cid = str(params["p_cohort_id"])
            memberships = self.store.setdefault("student_cohort_memberships", [])
            if not any(m["student_id"] == sid and m["cohort_id"] == cid and m.get("is_active")
                       for m in memberships):
                memberships.append({"student_id": sid, "cohort_id": cid, "is_active": True})
            return type("RPC", (), {"execute": lambda _s: _R(True)})()

        if name == "fn_add_students_cohort_membership":
            sids = [str(s) for s in (params.get("p_student_ids") or [])]
            cid = str(params["p_cohort_id"])
            memberships = self.store.setdefault("student_cohort_memberships", [])
            for sid in sids:
                if not any(m["student_id"] == sid and m["cohort_id"] == cid and m.get("is_active")
                           for m in memberships):
                    memberships.append({"student_id": sid, "cohort_id": cid, "is_active": True})
            return type("RPC", (), {"execute": lambda _s: _R(len(sids))})()

        assert name == "fn_backfill_assignment_items", f"unexpected rpc {name}"
        aid = str(params["p_assignment_id"])
        p_sids = params.get("p_student_ids")
        assignments = self.store.get("class_assignments", [])
        target = next((a for a in assignments if str(a["id"]) == aid), None)
        if not target:
            raise RuntimeError("assignment_not_found")
        if (target.get("recipient_scope") or "class") == "subset" and p_sids is None:
            raise RuntimeError("subset_needs_explicit_students")

        cid = str(target["cohort_id"])
        active_members = {
            str(m["student_id"])
            for m in self.store.get("student_cohort_memberships", [])
            if str(m["cohort_id"]) == cid and m.get("is_active")
        }
        eligible_students = active_members if p_sids is None else (active_members & {str(s) for s in p_sids})
        items = self.store.setdefault("class_assignment_items", [])
        existing = {str(i["student_id"]) for i in items if str(i["assignment_id"]) == aid}
        to_insert = sorted(eligible_students - existing)
        for sid in to_insert:
            items.append({"id": f"item-{aid}-{sid}", "assignment_id": aid, "student_id": sid})
        total = sum(1 for i in items if str(i["assignment_id"]) == aid)
        return type("RPC", (), {"execute": lambda _s: _R([{"added": len(to_insert), "student_count": total}])})()


def _class_assignment(aid, *, status="published", scope="class", due_at=None,
                      publish_at=None, created_at=None, cohort_id=COHORT, skill="listening"):
    return {
        "id": aid,
        "cohort_id": cohort_id,
        "skill": skill,
        "title": f"Bài {aid}",
        "status": status,
        "recipient_scope": scope,
        "due_at": due_at,
        "publish_at": publish_at,
        "created_at": created_at or NOW_UTC.isoformat(),
    }


def test_backfill_late_joiner_filters_assignments_is_idempotent_and_batches_rpcs():
    from services.class_assignment_service import backfill_late_joiner

    s1, s2, s3 = "s-1", "s-2", "s-3"
    store = {
        "cohorts": [{"id": COHORT, "is_active": True, "archived_at": None}],
        "student_cohort_memberships": [
            {"student_id": sid, "cohort_id": COHORT, "is_active": True}
            for sid in (OLD, s1, s2, s3)
        ],
        "writing_assignments": [
            _give(prompt_id="p-open", deadline=(NOW_UTC + timedelta(days=2)).isoformat()),
            _give(prompt_id="p-overdue", assignment_group_id="g-old",
                  deadline=(NOW_UTC - timedelta(hours=1)).isoformat()),
        ],
        "class_assignments": [
            # Eligible (3):
            _class_assignment("a-open-due", due_at=(NOW_UTC + timedelta(days=2)).isoformat()),
            _class_assignment("a-scheduled", due_at=(NOW_UTC + timedelta(days=5)).isoformat(),
                              publish_at=(NOW_UTC + timedelta(days=1)).isoformat()),
            _class_assignment("a-undated-3d", due_at=None, publish_at=None,
                              created_at=(NOW_UTC - timedelta(days=3)).isoformat(), skill="speaking"),
            # Ineligible (4):
            _class_assignment("a-overdue", due_at=(NOW_UTC - timedelta(minutes=1)).isoformat()),
            _class_assignment("a-subset", scope="subset", due_at=(NOW_UTC + timedelta(days=3)).isoformat()),
            _class_assignment("a-draft", status="draft", due_at=(NOW_UTC + timedelta(days=3)).isoformat()),
            _class_assignment("a-undated-20d", due_at=None, publish_at=None,
                              created_at=(NOW_UTC - timedelta(days=20)).isoformat(), skill="speaking"),
        ],
        "class_assignment_items": [],
    }
    db = _UnifiedBackfillSB(store)

    # Bulk 3 learners: 1 select on class_assignments, 3 RPC calls (= number of eligible class assignments, NOT 3 * 3).
    first = backfill_late_joiner(db, COHORT, [s1, s2, s3], now=NOW_UTC)
    assert first == {
        "backfilled": 3 + (3 * 3),  # 1 open Writing give * 3 learners + 3 class assignments * 3 learners = 12
        "backfill_failed": False,
        "backfill_partial": False,
    }
    assert db.select_counts.get("class_assignments") == 1
    backfill_rpcs = [c for c in db.rpc_calls if c[0] == "fn_backfill_assignment_items"]
    assert len(backfill_rpcs) == 3
    assert [c[1]["p_assignment_id"] for c in backfill_rpcs] == ["a-open-due", "a-scheduled", "a-undated-3d"]
    assert all(c[1]["p_student_ids"] == [s1, s2, s3] for c in backfill_rpcs)

    assigned_ids = {i["assignment_id"] for i in store["class_assignment_items"]}
    assert assigned_ids == {"a-open-due", "a-scheduled", "a-undated-3d"}

    # Second run is idempotent: added 0.
    second = backfill_late_joiner(db, COHORT, [s1, s2, s3], now=NOW_UTC)
    assert second == {"backfilled": 0, "backfill_failed": False, "backfill_partial": False}


def test_backfill_late_joiner_batch_50_fast_and_batch_51_marks_partial_for_writing_only():
    import time
    from services.class_assignment_service import backfill_late_joiner

    ids_50 = [f"s50-{i}" for i in range(50)]
    store_50 = {
        "cohorts": [{"id": COHORT, "is_active": True, "archived_at": None}],
        "student_cohort_memberships": [
            {"student_id": sid, "cohort_id": COHORT, "is_active": True}
            for sid in [OLD, *ids_50]
        ],
        "writing_assignments": [_give(prompt_id="p-1", deadline=(NOW_UTC + timedelta(days=2)).isoformat())],
        "class_assignments": [
            _class_assignment("a-1", due_at=(NOW_UTC + timedelta(days=2)).isoformat()),
            _class_assignment("a-2", due_at=None, publish_at=(NOW_UTC - timedelta(days=2)).isoformat()),
        ],
    }
    db_50 = _UnifiedBackfillSB(store_50)
    t0 = time.monotonic()
    out_50 = backfill_late_joiner(db_50, COHORT, ids_50, now=NOW_UTC)
    elapsed_50 = time.monotonic() - t0
    assert elapsed_50 < 1.0
    assert out_50 == {"backfilled": 150, "backfill_failed": False, "backfill_partial": False}
    assert len([c for c in db_50.rpc_calls if c[0] == "fn_backfill_assignment_items"]) == 2

    # Batch of 51: skips inline Writing (partial=True), STILL backfills all 51 on non-Writing class assignments.
    ids_51 = [f"s51-{i}" for i in range(51)]
    store_51 = {
        "cohorts": [{"id": COHORT, "is_active": True, "archived_at": None}],
        "student_cohort_memberships": [
            {"student_id": sid, "cohort_id": COHORT, "is_active": True}
            for sid in [OLD, *ids_51]
        ],
        "writing_assignments": [_give(prompt_id="p-1", deadline=(NOW_UTC + timedelta(days=2)).isoformat())],
        "class_assignments": [
            _class_assignment("a-1", due_at=(NOW_UTC + timedelta(days=2)).isoformat()),
            _class_assignment("a-2", due_at=(NOW_UTC + timedelta(days=4)).isoformat()),
        ],
    }
    db_51 = _UnifiedBackfillSB(store_51)
    t1 = time.monotonic()
    out_51 = backfill_late_joiner(db_51, COHORT, ids_51, now=NOW_UTC)
    elapsed_51 = time.monotonic() - t1
    assert elapsed_51 < 1.0
    assert out_51 == {"backfilled": 102, "backfill_failed": False, "backfill_partial": True}
    assert [w for w in store_51["writing_assignments"] if w["student_id"] != OLD] == []
    assert len(store_51["class_assignment_items"]) == 102
    assert len([c for c in db_51.rpc_calls if c[0] == "fn_backfill_assignment_items"]) == 2


def test_cohorts_routes_and_activation_followup_run_unified_backfill_and_survive_rpc_failure(monkeypatch):
    import asyncio
    from routers import auth as auth_module
    from routers import cohorts as cohorts_module

    async def _admin(_authz):
        return {"id": "admin-1"}

    monkeypatch.setattr(cohorts_module, "require_admin", _admin)

    now_real = datetime.now(timezone.utc)
    future_due = (now_real + timedelta(days=3)).isoformat()
    store = {
        "cohorts": [{"id": COHORT, "name": "Lớp A", "is_active": True, "archived_at": None}],
        "students": [
            {"id": "s-a", "student_code": "SA", "full_name": "A", "archived_at": None},
            {"id": "s-b", "student_code": "SB", "full_name": "B", "archived_at": None},
        ],
        "student_cohort_memberships": [
            {"student_id": OLD, "cohort_id": COHORT, "is_active": True},
        ],
        "writing_assignments": [_give(prompt_id="p-w", deadline=future_due)],
        "class_assignments": [_class_assignment("a-l", due_at=future_due, created_at=now_real.isoformat())],
    }

    # 1) RPC failure still assigns learner to cohort and reports backfill_failed=True.
    failing_db = _UnifiedBackfillSB(store, fail_rpc=True)
    monkeypatch.setattr(cohorts_module, "supabase_admin", failing_db)
    res_fail = asyncio.run(
        cohorts_module.assign_student_to_cohort(
            COHORT, cohorts_module.AssignStudentRequest(student_id="s-a"), authorization="Bearer x",
        )
    )
    assert res_fail == {
        "ok": True,
        "student_id": "s-a",
        "cohort_id": COHORT,
        "backfilled": 1,  # Writing succeeded, class RPC failed
        "backfill_failed": True,
        "backfill_partial": False,
    }

    # 2) Healthy bulk route backfills remaining items cleanly.
    healthy_db = _UnifiedBackfillSB(store, fail_rpc=False)
    monkeypatch.setattr(cohorts_module, "supabase_admin", healthy_db)
    res_ok = asyncio.run(
        cohorts_module.bulk_assign_students_to_cohort(
            COHORT, cohorts_module.BulkAssignStudentsRequest(student_ids=["s-a", "s-b"]), authorization="Bearer x",
        )
    )
    assert res_ok == {
        "ok": True,
        "cohort_id": COHORT,
        "assigned": 2,
        "backfilled": 3,  # s-b Writing (1) + a-l for s-a & s-b (2)
        "backfill_failed": False,
        "backfill_partial": False,
    }

    # 3) Code activation follow-up (_record_claim_followups_locked) backfills BOTH Writing and class ledger.
    act_store = {
        "cohorts": [{"id": COHORT, "is_active": True, "archived_at": None}],
        "user_code_assignments": [],
        "student_cohort_memberships": [
            {"student_id": OLD, "cohort_id": COHORT, "is_active": True},
            {"student_id": "s-act", "cohort_id": COHORT, "is_active": True},
        ],
        "writing_assignments": [_give(prompt_id="p-act", deadline=future_due)],
        "class_assignments": [_class_assignment("a-act", due_at=future_due, created_at=now_real.isoformat())],
    }
    act_db = _UnifiedBackfillSB(act_store)
    act_db.table("user_code_assignments").upsert = lambda payload, **_kw: act_db.table("user_code_assignments").insert(payload)
    monkeypatch.setattr(auth_module, "thread_supabase_admin", lambda: act_db)
    auth_module._record_claim_followups_locked("u-act", "code-act", "s-act", COHORT)
    assert [w["prompt_id"] for w in act_store["writing_assignments"] if w["student_id"] == "s-act"] == ["p-act"]
    assert [i["assignment_id"] for i in act_store["class_assignment_items"] if i["student_id"] == "s-act"] == ["a-act"]


def test_late_joiner_backfill_paginates_past_1000_expired_published_class_assignments():
    """PostgREST caps un-ranged selects at 1000 rows; 1000 expired published rows
    must not hide an open published assignment on page 2."""
    from services.class_assignment_service import backfill_late_joiner

    expired_due = "2026-10-01T00:00:00+00:00"
    open_due = "2026-11-15T00:00:00+00:00"
    rows = [
        _class_assignment(f"a-{i:04d}-expired", due_at=expired_due, created_at="2026-09-01T00:00:00+00:00")
        for i in range(1000)
    ]
    rows.append(
        _class_assignment("a-1000-open", due_at=open_due, created_at="2026-10-20T00:00:00+00:00")
    )
    store = {
        "student_cohort_memberships": [
            {"student_id": NEW, "cohort_id": COHORT, "is_active": True},
        ],
        "writing_assignments": [],
        "class_assignments": rows,
        "class_assignment_items": [],
    }
    db = _UnifiedBackfillSB(store, page_cap=1000)
    res = backfill_late_joiner(
        db, cohort_id=COHORT, student_ids=[NEW], now=NOW_UTC,
    )
    assert res == {"backfilled": 1, "backfill_failed": False, "backfill_partial": False}
    assert [i["assignment_id"] for i in store["class_assignment_items"] if i["student_id"] == NEW] == ["a-1000-open"]
    assert db.select_counts["class_assignments"] >= 2
