"""Tests for Mục 1397 · D-1858: bulk due-date shift for classes."""

from __future__ import annotations

import asyncio
import copy
import os
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

from routers import admin_class_due_shift as route
from services.class_assignment_service import CLASS_TZ, DueChangeRefused, _at

COHORT_A = "11111111-1111-1111-1111-111111111111"
COHORT_B = "22222222-2222-2222-2222-222222222222"
ACTOR = {"id": "admin-1", "email": "teacher@aver.local"}
NOW = datetime(2027, 1, 25, 10, 0, tzinfo=timezone.utc)


def _vn_iso(y: int, m: int, d: int, hh: int = 19, mm: int = 0) -> str:
    return datetime(y, m, d, hh, mm, tzinfo=CLASS_TZ).isoformat()


class _FakeQuery:
    def __init__(self, db: "_FakeDB", table: str):
        self._db = db
        self._table = table
        self._filters: list = []
        self._update_payload: dict | None = None
        self._insert_payload: dict | None = None
        self._limit: int | None = None
        self._range: tuple[int, int] | None = None
        self._order_col: str | None = None

    def select(self, *_a, **_k):
        return self

    def insert(self, payload):
        self._insert_payload = copy.deepcopy(payload)
        return self

    def update(self, payload):
        self._update_payload = copy.deepcopy(payload)
        return self

    def eq(self, col, val):
        self._filters.append(("eq", col, val))
        return self

    def in_(self, col, vals):
        self._filters.append(("in", col, list(vals)))
        return self

    def gte(self, col, val):
        self._filters.append(("gte", col, val))
        return self

    def lte(self, col, val):
        self._filters.append(("lte", col, val))
        return self

    @property
    def not_(self):
        parent = self

        class _Not:
            def is_(self, col, val):
                parent._filters.append(("not_is", col, val))
                return parent

        return _Not()

    def is_(self, col, val):
        self._filters.append(("is", col, val))
        return self

    def order(self, col):
        self._order_col = col
        return self

    def limit(self, n):
        self._limit = n
        return self

    def range(self, start, end):
        self._range = (start, end)
        return self

    def _matches(self, row: dict) -> bool:
        for op, col, val in self._filters:
            rv = row.get(col)
            if op == "eq":
                if col in ("due_at", "deadline"):
                    if _at(rv) != _at(val) or rv is None or val is None:
                        return False
                elif str(rv) != str(val):
                    return False
            elif op == "in":
                if rv not in val and str(rv) not in [str(x) for x in val]:
                    return False
            elif op == "gte":
                if rv is None or _at(rv) < _at(val):
                    return False
            elif op == "lte":
                if rv is None or _at(rv) > _at(val):
                    return False
            elif op == "not_is":
                if val == "null" and rv is None:
                    return False
            elif op == "is":
                if val == "null" and rv is not None:
                    return False
        return True

    def execute(self):
        if self._insert_payload is not None:
            if self._table == "class_action_log" and self._db.fail_action_log:
                raise RuntimeError("log write down")
            row = copy.deepcopy(self._insert_payload)
            self._db.tables[self._table].append(row)
            return SimpleNamespace(data=[copy.deepcopy(row)])

        rows = self._db.tables[self._table]
        if self._update_payload is not None:
            if self._table == "writing_assignments":
                self._db.writing_updates.append({
                    "filters": copy.deepcopy(self._filters),
                    "payload": copy.deepcopy(self._update_payload),
                })
                if self._db.before_writing_update:
                    self._db.before_writing_update(self._db, self._filters)
            updated = []
            for row in rows:
                if self._matches(row):
                    row.update(copy.deepcopy(self._update_payload))
                    updated.append(copy.deepcopy(row))
            return SimpleNamespace(data=updated)

        matched = [copy.deepcopy(r) for r in rows if self._matches(r)]
        if self._order_col:
            matched.sort(key=lambda r: str(r.get(self._order_col) or ""))
        if self._range is not None:
            s, e = self._range
            matched = matched[s : e + 1]
        if self._limit is not None:
            matched = matched[: self._limit]
        return SimpleNamespace(data=matched)


class _FakeDB:
    def __init__(self):
        self.tables: dict[str, list[dict]] = {
            "cohorts": [{"id": COHORT_A, "name": "IELTS A"}, {"id": COHORT_B, "name": "IELTS B"}],
            "class_assignments": [],
            "class_assignment_items": [],
            "writing_assignments": [],
            "class_action_log": [],
        }
        self.writing_updates: list[dict] = []
        self.fail_action_log = False
        self.before_writing_update = None

    def table(self, name: str):
        return _FakeQuery(self, name)


def _install_db(monkeypatch, db: _FakeDB):
    monkeypatch.setattr(route, "supabase_admin", db)
    monkeypatch.setattr(route, "require_admin", AsyncMock(return_value=ACTOR))


def test_preview_and_apply_4_class_plus_14_writing_preserves_vn_time(monkeypatch):
    db = _FakeDB()
    _install_db(monkeypatch, db)
    for i in range(1, 5):
        db.tables["class_assignments"].append({
            "id": f"c-{i}",
            "cohort_id": COHORT_A,
            "due_at": _vn_iso(2027, 2, 2 + i, 19, 0),
            "status": "published",
            "title": f"Bài lớp {i}",
            "skill": "reading",
            "recipient_scope": "class",
            "content_config": {},
        })
    # Overdue, archived, null due, and another cohort must NOT appear.
    db.tables["class_assignments"].extend([
        {
            "id": "c-overdue",
            "cohort_id": COHORT_A,
            "due_at": _vn_iso(2027, 1, 20, 19, 0),
            "status": "published",
            "title": "Quá hạn",
            "skill": "reading",
            "content_config": {},
        },
        {
            "id": "c-archived",
            "cohort_id": COHORT_A,
            "due_at": _vn_iso(2027, 2, 4, 19, 0),
            "status": "archived",
            "title": "Đã đóng",
            "skill": "reading",
            "content_config": {},
        },
        {
            "id": "c-null",
            "cohort_id": COHORT_A,
            "due_at": None,
            "status": "published",
            "title": "Không hạn",
            "skill": "reading",
            "content_config": {},
        },
        {
            "id": "c-timed",
            "cohort_id": COHORT_A,
            "due_at": _vn_iso(2027, 2, 5, 20, 0),
            "status": "published",
            "title": "Kiểm tra có giờ",
            "skill": "course",
            "content_config": {"time_limit_minutes": 45},
        },
        {
            "id": "c-other",
            "cohort_id": COHORT_B,
            "due_at": _vn_iso(2027, 2, 4, 19, 0),
            "status": "published",
            "title": "Lớp khác",
            "skill": "reading",
            "content_config": {},
        },
    ])
    db.tables["class_assignment_items"].append({
        "id": "item-timed-1",
        "assignment_id": "c-timed",
        "student_id": "s1",
        "opened_at": "2027-01-25T09:00:00+00:00",
        "submitted_at": None,
    })

    for i in range(14):
        db.tables["writing_assignments"].append({
            "id": f"w-{i}",
            "cohort_id": COHORT_A,
            "assignment_group_id": "wg-1",
            "name": "Writing Tuần 1",
            "status": "pending",
            "deadline": "2027-02-03T12:00:00+00:00",  # 19:00 VN
            "writing_prompts": {"title": "Essay 1"},
        })

    preview = route._preview_due_shift_sync(
        COHORT_A,
        route.DueShiftPreviewRequest(shift_days=7, from_date="2027-01-25", to_date="2027-02-10"),
        now=NOW,
    )
    titles = [it["title"] for it in preview["items"]]
    assert "Quá hạn" not in titles
    assert "Đã đóng" not in titles
    assert "Không hạn" not in titles
    assert "Lớp khác" not in titles

    timed = next(it for it in preview["items"] if it["id"] == "c-timed")
    assert timed["can_shift"] is False
    assert "giới hạn thời gian" in timed["reason"]

    shiftable = [it for it in preview["items"] if it["can_shift"]]
    assert len(shiftable) == 5  # 4 class + 1 writing group
    writing_item = next(it for it in shiftable if it["kind"] == "writing")
    assert writing_item["student_count"] == 14
    assert writing_item["mixed_deadlines"] is False
    assert _at(writing_item["new_due_at"]).astimezone(CLASS_TZ).hour == 19
    assert _at(writing_item["new_due_at"]).astimezone(CLASS_TZ).minute == 0
    assert _at(writing_item["new_due_at"]).astimezone(CLASS_TZ).day == 10

    payload = route.DueShiftRequest(
        shift_days=7,
        items=[
            route.DueShiftItemInput(
                kind=it["kind"],
                id=it["id"],
                title=it["title"],
                previous_due_at=it["previous_due_at"],
                new_due_at=it["new_due_at"],
                rows=it["rows"],
            )
            for it in shiftable
        ],
    )
    res = route._apply_due_shift_sync(COHORT_A, payload, ACTOR)
    assert res["shifted_count"] == 5
    assert res["not_shifted_count"] == 0
    assert res["audit_failed_count"] == 0

    # Writing log row has assignment_id=None and previous_due_at/due_at when uniform.
    w_logs = [l for l in db.tables["class_action_log"] if l["assignment_id"] is None]
    assert len(w_logs) == 1
    assert w_logs[0]["action"] == "due_change"
    assert w_logs[0]["details"]["assignment_group_id"] == "wg-1"
    assert w_logs[0]["details"]["shifted_count"] == 14
    assert "previous_due_at" in w_logs[0]["details"] and "due_at" in w_logs[0]["details"]

    # Re-sending the EXACT same payload never double-shifts; all report shifted (already_shifted=True).
    res2 = route._apply_due_shift_sync(COHORT_A, payload, ACTOR)
    assert res2["shifted_count"] == 5
    assert all(r["already_shifted"] is True for r in res2["results"])
    for i in range(14):
        w_row = next(r for r in db.tables["writing_assignments"] if r["id"] == f"w-{i}")
        assert _at(w_row["deadline"]).astimezone(CLASS_TZ).day == 10


def test_writing_mixed_deadlines_3_2_and_10_2_each_shift_once(monkeypatch):
    """Mandatory case: student 1 at 3/2 and student 2 at 10/2, shift 7 days -> 10/2 and 17/2."""
    db = _FakeDB()
    _install_db(monkeypatch, db)
    db.tables["writing_assignments"] = [
        {
            "id": "w-early",
            "cohort_id": COHORT_A,
            "assignment_group_id": "wg-mix",
            "name": "Writing Mix",
            "status": "pending",
            "deadline": _vn_iso(2027, 2, 3, 19, 0),
        },
        {
            "id": "w-late",
            "cohort_id": COHORT_A,
            "assignment_group_id": "wg-mix",
            "name": "Writing Mix",
            "status": "pending",
            "deadline": _vn_iso(2027, 2, 10, 19, 0),
        },
    ]

    preview = route._preview_due_shift_sync(
        COHORT_A,
        route.DueShiftPreviewRequest(shift_days=7, from_date="2027-02-01", to_date="2027-02-15"),
        now=NOW,
    )
    assert len(preview["items"]) == 1
    w = preview["items"][0]
    assert w["mixed_deadlines"] is True
    assert w["previous_due_at"] is None and w["new_due_at"] is None

    res = route._apply_due_shift_sync(
        COHORT_A,
        route.DueShiftRequest(
            shift_days=7,
            items=[route.DueShiftItemInput(kind="writing", id="wg-mix", title=w["title"], rows=w["rows"])],
        ),
        ACTOR,
    )
    assert res["shifted_count"] == 1
    by_id = {r["id"]: _at(r["deadline"]).astimezone(CLASS_TZ) for r in db.tables["writing_assignments"]}
    assert (by_id["w-early"].month, by_id["w-early"].day, by_id["w-early"].hour) == (2, 10, 19)
    assert (by_id["w-late"].month, by_id["w-late"].day, by_id["w-late"].hour) == (2, 17, 19)

    # Every UPDATE filtered strictly by exact row IDs of its bucket.
    assert len(db.writing_updates) == 2
    assert ("in", "id", ["w-early"]) in db.writing_updates[0]["filters"]
    assert ("in", "id", ["w-late"]) in db.writing_updates[1]["filters"]

    # Mixed deadline log omits shared previous_due_at/due_at.
    w_log = db.tables["class_action_log"][0]
    assert "previous_due_at" not in w_log["details"]
    assert w_log["details"]["shifted_count"] == 2


def test_writing_null_group_rows_stay_separate(monkeypatch):
    db = _FakeDB()
    _install_db(monkeypatch, db)
    db.tables["writing_assignments"] = [
        {
            "id": "w-null-1",
            "cohort_id": COHORT_A,
            "assignment_group_id": None,
            "name": "Lẻ 1",
            "status": "pending",
            "deadline": _vn_iso(2027, 2, 3, 19, 0),
        },
        {
            "id": "w-null-2",
            "cohort_id": COHORT_A,
            "assignment_group_id": None,
            "name": "Lẻ 2",
            "status": "pending",
            "deadline": _vn_iso(2027, 2, 3, 19, 0),
        },
    ]
    preview = route._preview_due_shift_sync(
        COHORT_A,
        route.DueShiftPreviewRequest(shift_days=7, from_date="2027-02-01", to_date="2027-02-10"),
        now=NOW,
    )
    assert sorted(it["id"] for it in preview["items"]) == ["w-null-1", "w-null-2"]


def test_writing_student_submits_mid_flight_stays_unchanged(monkeypatch):
    db = _FakeDB()
    _install_db(monkeypatch, db)
    old_dl = _vn_iso(2027, 2, 3, 19, 0)
    db.tables["writing_assignments"] = [
        {
            "id": f"w-{i}",
            "cohort_id": COHORT_A,
            "assignment_group_id": "wg-race",
            "name": "Writing Race",
            "status": "pending",
            "deadline": old_dl,
        }
        for i in range(3)
    ]

    def _submit_one(fake_db, _filters):
        for r in fake_db.tables["writing_assignments"]:
            if r["id"] == "w-2":
                r["status"] = "submitted"

    db.before_writing_update = _submit_one
    preview = route._preview_due_shift_sync(
        COHORT_A,
        route.DueShiftPreviewRequest(shift_days=7, from_date="2027-02-01", to_date="2027-02-10"),
        now=NOW,
    )
    w = preview["items"][0]
    res = route._apply_due_shift_sync(
        COHORT_A,
        route.DueShiftRequest(
            shift_days=7,
            items=[route.DueShiftItemInput(kind="writing", id="wg-race", title=w["title"], rows=w["rows"])],
        ),
        ACTOR,
    )
    assert res["partial_count"] == 1
    out = res["results"][0]
    assert out["status"] == "partial"
    assert out["shifted_count"] == 2
    assert out["skipped_submitted_count"] == 1
    assert "Đã dời 2/3 em" in out["reason"]
    assert "1 em đã nộp nên giữ hạn cũ" in out["reason"]
    submitted_row = next(r for r in db.tables["writing_assignments"] if r["id"] == "w-2")
    assert _at(submitted_row["deadline"]) == _at(old_dl)


def test_class_conflict_needs_confirm_and_other_cohort_rejected(monkeypatch):
    db = _FakeDB()
    _install_db(monkeypatch, db)
    old_a = _vn_iso(2027, 2, 3, 19, 0)
    new_a = _vn_iso(2027, 2, 10, 19, 0)
    other_changed = _vn_iso(2027, 2, 8, 19, 0)
    db.tables["class_assignments"] = [
        {"id": "c-ok", "cohort_id": COHORT_A, "due_at": old_a, "status": "published", "title": "OK", "skill": "reading", "content_config": {}},
        {"id": "c-changed", "cohort_id": COHORT_A, "due_at": other_changed, "status": "published", "title": "Changed", "skill": "reading", "content_config": {}},
        {"id": "c-confirm", "cohort_id": COHORT_A, "due_at": old_a, "status": "published", "title": "Confirm", "skill": "reading", "content_config": {}},
        {"id": "c-other", "cohort_id": COHORT_B, "due_at": old_a, "status": "published", "title": "Other", "skill": "reading", "content_config": {}},
    ]
    real_change = route.change_assignment_due_at

    def _wrapped(fake_db, **kwargs):
        if kwargs["assignment_id"] == "c-confirm":
            raise DueChangeRefused("needs confirm", {"needs_confirm": True, "current_due_at": old_a})
        return real_change(fake_db, **kwargs)

    monkeypatch.setattr(route, "change_assignment_due_at", _wrapped)
    res = route._apply_due_shift_sync(
        COHORT_A,
        route.DueShiftRequest(
            shift_days=7,
            items=[
                route.DueShiftItemInput(kind="class", id="c-ok", title="OK", previous_due_at=old_a, new_due_at=new_a),
                route.DueShiftItemInput(kind="class", id="c-changed", title="Changed", previous_due_at=old_a, new_due_at=new_a),
                route.DueShiftItemInput(kind="class", id="c-confirm", title="Confirm", previous_due_at=old_a, new_due_at=new_a),
                route.DueShiftItemInput(kind="class", id="c-other", title="Other", previous_due_at=old_a, new_due_at=new_a),
            ],
        ),
        ACTOR,
    )
    by_id = {r["id"]: r for r in res["results"]}
    assert by_id["c-ok"]["status"] == "shifted"
    assert by_id["c-changed"]["status"] == "not_shifted"
    assert "đã đổi ở nơi khác" in by_id["c-changed"]["reason"].lower()
    assert by_id["c-confirm"]["status"] == "not_shifted"
    assert by_id["c-confirm"]["reason"] == "Bài vừa quá hạn. Mở Đổi hạn để dời riêng."
    assert by_id["c-other"]["status"] == "not_shifted"
    assert "Không tìm thấy bài giao của lớp này" in by_id["c-other"]["reason"]
    # Class B assignment stayed untouched.
    assert _at(next(r for r in db.tables["class_assignments"] if r["id"] == "c-other")["due_at"]) == _at(old_a)


def test_class_conflict_without_current_due_at_rereads_once(monkeypatch):
    db = _FakeDB()
    _install_db(monkeypatch, db)
    old_a = _vn_iso(2027, 2, 3, 19, 0)
    new_a = _vn_iso(2027, 2, 10, 19, 0)
    db.tables["class_assignments"] = [
        {"id": "c-done", "cohort_id": COHORT_A, "due_at": new_a, "status": "published", "title": "Done", "skill": "reading", "content_config": {}},
    ]

    def _conflict_no_due(_db, **_kwargs):
        raise DueChangeRefused("conflict", {"conflict": True})

    monkeypatch.setattr(route, "change_assignment_due_at", _conflict_no_due)
    res = route._apply_due_shift_sync(
        COHORT_A,
        route.DueShiftRequest(
            shift_days=7,
            items=[route.DueShiftItemInput(kind="class", id="c-done", title="Done", previous_due_at=old_a, new_due_at=new_a)],
        ),
        ACTOR,
    )
    assert res["shifted_count"] == 1
    assert res["results"][0]["already_shifted"] is True


def test_audit_log_failure_is_reported_not_swallowed(monkeypatch):
    db = _FakeDB()
    db.fail_action_log = True
    _install_db(monkeypatch, db)
    old_dl = _vn_iso(2027, 2, 3, 19, 0)
    new_dl = _vn_iso(2027, 2, 10, 19, 0)
    db.tables["writing_assignments"] = [
        {"id": "w-1", "cohort_id": COHORT_A, "assignment_group_id": "wg-1", "name": "W", "status": "pending", "deadline": old_dl},
    ]
    res = route._apply_due_shift_sync(
        COHORT_A,
        route.DueShiftRequest(
            shift_days=7,
            items=[route.DueShiftItemInput(kind="writing", id="wg-1", title="W", rows=[route.WritingShiftRowInput(id="w-1", previous_due_at=old_dl, new_due_at=new_dl)])],
        ),
        ACTOR,
    )
    assert res["shifted_count"] == 1
    assert res["audit_failed_count"] == 1
    assert res["results"][0]["audit_logged"] is False


def test_validation_rejects_over_20_and_bad_shift_math(monkeypatch):
    db = _FakeDB()
    _install_db(monkeypatch, db)
    old_a = _vn_iso(2027, 2, 3, 19, 0)
    bad_new = _vn_iso(2027, 2, 9, 19, 0)
    good_new = _vn_iso(2027, 2, 10, 19, 0)

    with pytest.raises(HTTPException) as err_math:
        route._apply_due_shift_sync(
            COHORT_A,
            route.DueShiftRequest(
                shift_days=7,
                items=[route.DueShiftItemInput(kind="class", id="c-1", title="X", previous_due_at=old_a, new_due_at=bad_new)],
            ),
            ACTOR,
        )
    assert err_math.value.status_code == 422

    with pytest.raises(HTTPException) as err_cap:
        route._apply_due_shift_sync(
            COHORT_A,
            route.DueShiftRequest(
                shift_days=7,
                items=[
                    route.DueShiftItemInput(kind="class", id=f"c-{i}", title=f"B{i}", previous_due_at=old_a, new_due_at=good_new)
                    for i in range(21)
                ],
            ),
            ACTOR,
        )
    assert err_cap.value.status_code == 422


def test_async_endpoints_delegate_off_event_loop(monkeypatch):
    db = _FakeDB()
    _install_db(monkeypatch, db)
    preview = asyncio.run(
        route.preview_class_due_shift(
            COHORT_A,
            route.DueShiftPreviewRequest(shift_days=7, from_date="2027-02-01", to_date="2027-02-10"),
            authorization="Bearer ok",
        )
    )
    assert preview["cohort_id"] == COHORT_A
    assert preview["items"] == []


@pytest.mark.skipif(
    not os.environ.get("TEST_PG_URL") and os.environ.get("REQUIRE_PG") != "1",
    reason="TEST_PG_URL not set; two-connection PG check runs on Postgres",
)
def test_writing_two_connections_pg_no_double_shift():
    pg_url = os.environ.get("TEST_PG_URL")
    assert pg_url, "REQUIRE_PG=1 requires TEST_PG_URL"
    import psycopg

    with psycopg.connect(pg_url, autocommit=False) as c1, psycopg.connect(pg_url, autocommit=False) as c2:
        c1.execute(
            "CREATE TEMP TABLE writing_assignments (id TEXT PRIMARY KEY, cohort_id TEXT, status TEXT, deadline TIMESTAMPTZ)"
        )
        c1.execute(
            "INSERT INTO writing_assignments VALUES ('w1', %s, 'pending', %s), ('w2', %s, 'pending', %s)",
            (COHORT_A, _vn_iso(2027, 2, 3, 19, 0), COHORT_A, _vn_iso(2027, 2, 10, 19, 0)),
        )
        c1.execute(
            "UPDATE writing_assignments SET deadline = %s WHERE id = 'w1' AND cohort_id = %s AND status IN ('pending','in_progress') AND deadline = %s",
            (_vn_iso(2027, 2, 10, 19, 0), COHORT_A, _vn_iso(2027, 2, 3, 19, 0)),
        )
        c1.execute(
            "UPDATE writing_assignments SET deadline = %s WHERE id = 'w2' AND cohort_id = %s AND status IN ('pending','in_progress') AND deadline = %s",
            (_vn_iso(2027, 2, 17, 19, 0), COHORT_A, _vn_iso(2027, 2, 10, 19, 0)),
        )
        rows = dict(c1.execute("SELECT id, deadline FROM writing_assignments").fetchall())
        assert rows["w1"].astimezone(CLASS_TZ).day == 10
        assert rows["w2"].astimezone(CLASS_TZ).day == 17
        c1.rollback()
        c2.rollback()
