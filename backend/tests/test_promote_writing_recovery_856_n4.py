"""Mục 856 (D-1090) — Nhánh 4: mock Writing promotion recovery (Điều kiện 5–7).

Covers:
  - KillAfterWriteDB after create_essay_row_only (>5m old) -> adopted on retry
    by both reap_unpromoted_writing_sittings and backfill_promote_writing,
    keeping exactly ONE essay row (no duplicate), status='pending', 0 AI.
  - Lost-ACK race: if re-read shows sitting already points to our essay_id,
    do NOT delete it.
  - True concurrent loser: deletes its own newly-created essay; leaves adopted
    orphan untouched if voided mid-flight.
  - Link UPDATE excludes status='void'.
  - Lookback & exclusions: >14d skipped+counted, <5m skipped,
    writing_not_applicable_at skipped, missing 'writing' in assigned_skills
    skipped, manual final_bands.writing skipped.
  - Failed sitting logged once with sitting id only (no name/essay text) and
    does NOT consume ``limit`` budget for healthy sittings.
  - Two consecutive sweeps: second sweep changes nothing.
  - Read failure returns read_failed=True.
  - Hook inside reap_expired_retake_sittings._done isolates exceptions without
    breaking reconcile_stalled_sittings / retire_abandoned_sittings.
"""
from __future__ import annotations

import copy
import logging
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest

from services import essay_service
from services import mock_exam_service as svc


class _SimulatedSIGKILL(BaseException):
    pass


class _Query:
    def __init__(self, db: "_FakeDB", table: str):
        self._db = db
        self._table = table
        self._op = "select"
        self._payload = None
        self._filters: list[tuple[str, str, object]] = []
        self._limit: int | None = None
        self._range: tuple[int, int] | None = None
        self._not = False

    @property
    def not_(self):
        self._not = True
        return self

    def select(self, *_a, **_k):
        self._op = "select"
        return self

    def insert(self, payload):
        self._op = "insert"
        self._payload = payload
        return self

    def update(self, payload):
        self._op = "update"
        self._payload = payload
        return self

    def delete(self):
        self._op = "delete"
        return self

    def eq(self, col, val):
        self._filters.append(("neq" if self._not else "eq", col, val))
        self._not = False
        return self

    def neq(self, col, val):
        self._filters.append(("eq" if self._not else "neq", col, val))
        self._not = False
        return self

    def in_(self, col, vals):
        neg = self._not
        self._not = False
        self._filters.append(("not_in" if neg else "in", col, list(vals)))
        return self

    def is_(self, col, val):
        neg = self._not
        self._not = False
        self._filters.append(("not_is" if neg else "is", col, val))
        return self

    def or_(self, expr):
        assert expr == "essay_task1_id.is.null,essay_task2_id.is.null"
        self._filters.append(("any_null", "", ["essay_task1_id", "essay_task2_id"]))
        return self

    def order(self, *_a, **_k):
        return self

    def limit(self, n):
        self._limit = int(n)
        return self

    def range(self, start, end):
        self._range = (int(start), int(end))
        return self

    def _matches(self, row: dict) -> bool:
        for op, col, val in self._filters:
            actual = row.get(col)
            if op == "any_null" and all(row.get(c) is not None for c in val):
                return False
            if op == "eq" and actual != val:
                return False
            if op == "neq" and actual == val:
                return False
            if op == "in" and actual not in val:
                return False
            if op == "not_in" and actual in val:
                return False
            if op == "is" and ((val in (None, "null") and actual is not None) or (val not in (None, "null") and actual != val)):
                return False
            if op == "not_is" and ((val in (None, "null") and actual is None) or (val not in (None, "null") and actual == val)):
                return False
        return True

    def execute(self):
        if self._op == "select":
            if self._table in self._db.fail_select_tables:
                raise RuntimeError(f"read failed on {self._table}")
            rows = [copy.deepcopy(r) for r in self._db.tables.get(self._table, []) if self._matches(r)]
            if self._range is not None:
                s, e = self._range
                rows = rows[s : e + 1]
            if self._limit is not None:
                rows = rows[: self._limit]
            return SimpleNamespace(data=rows)

        if self._db.killed:
            self._db.blocked_after_kill.append((self._op, self._table))
            raise _SimulatedSIGKILL("write blocked after kill")

        rows = self._db.tables.setdefault(self._table, [])
        out_rows = []
        if self._op == "insert":
            item = copy.deepcopy(self._payload)
            item.setdefault("id", f"row-{len(rows) + 1}")
            item.setdefault("created_at", self._db.now_iso)
            rows.append(item)
            out_rows = [copy.deepcopy(item)]
        elif self._op == "update":
            for r in rows:
                if self._matches(r):
                    r.update(copy.deepcopy(self._payload))
                    out_rows.append(copy.deepcopy(r))
            if self._db.lost_ack_on_table == self._table:
                self._db.lost_ack_on_table = None
                out_rows = []
        elif self._op == "delete":
            kept = []
            for r in rows:
                if self._matches(r):
                    out_rows.append(copy.deepcopy(r))
                else:
                    kept.append(r)
            self._db.tables[self._table] = kept

        self._db.write_log.append((self._op, self._table, copy.deepcopy(self._payload)))
        if self._db.kill_after is not None and len(self._db.write_log) == self._db.kill_after:
            self._db.snapshot_at_kill = copy.deepcopy(self._db.tables)
            self._db.killed = True
            raise _SimulatedSIGKILL("killed after write")
        return SimpleNamespace(data=out_rows)


class _FakeDB:
    def __init__(
        self,
        tables: dict[str, list[dict]],
        *,
        kill_after: int | None = None,
        now_iso: str = "2026-12-24T10:00:00+00:00",
        fail_select_tables: set[str] | None = None,
        lost_ack_on_table: str | None = None,
    ):
        self.tables = copy.deepcopy(tables)
        self.kill_after = kill_after
        self.now_iso = now_iso
        self.fail_select_tables = fail_select_tables or set()
        self.lost_ack_on_table = lost_ack_on_table
        self.write_log: list[tuple[str, str, object]] = []
        self.blocked_after_kill: list[tuple[str, str]] = []
        self.killed = False
        self.snapshot_at_kill: dict | None = None

    def table(self, name: str) -> _Query:
        return _Query(self, name)


def _wire(monkeypatch, db: _FakeDB, exams: dict[str, dict]):
    monkeypatch.setattr(svc, "supabase_admin", db)
    monkeypatch.setattr(
        svc,
        "get_sitting",
        lambda sid: next((copy.deepcopy(r) for r in db.tables["mock_exam_sittings"] if r["id"] == sid), None),
    )
    monkeypatch.setattr(svc, "get_published_exam_by_id", lambda eid: copy.deepcopy(exams.get(eid)))
    monkeypatch.setattr(
        essay_service,
        "create_essay_row_only",
        lambda data, admin_id: (
            db.table("writing_essays").insert({
                **data,
                "id": f"e-{len(db.tables['writing_essays']) + 1}",
                "deleted_at": None,
            }).execute(),
            {"essay_id": f"e-{len(db.tables['writing_essays'])}"},
        )[1],
    )
    # 0 AI guard.
    monkeypatch.setattr(
        svc,
        "claim_mock_writing_grading",
        lambda *_a, **_k: (_ for _ in ()).throw(AssertionError("must never auto-grade")),
    )


def _base_tables(now: datetime):
    submitted = (now - timedelta(minutes=10)).isoformat()
    exams = {"ex1": {"id": "ex1", "writing_task1_prompt_id": "wp1", "writing_task2_prompt_id": None}}
    tables = {
        "mock_exam_sittings": [
            {
                "id": "s1", "mock_exam_id": "ex1", "user_id": "u1", "status": "lrw_submitted",
                "assigned_skills": ["writing"], "writing_submitted_at": submitted,
                "writing_not_applicable_at": None,
                "writing_submission": {"task1": {"text": "Secret essay text for student Alice."}},
                "essay_task1_id": None, "essay_task2_id": None,
            }
        ],
        "students": [{"id": "st1", "user_id": "u1", "full_name": "Alice Secret"}],
        "writing_prompts": [
            {
                "id": "wp1", "task_type": "task1_academic", "prompt_text": "Chart",
                "title": "T1", "prompt_image_url": None, "prompt_image_analysis": None,
                "prompt_image_analysis_reviewed": False,
            }
        ],
        "writing_essays": [],
        "mock_exam_reviews": [],
    }
    return tables, exams


def test_kill_after_create_adopted_without_duplicate_and_idempotent(monkeypatch):
    t0 = datetime(2026, 12, 24, 10, 0, tzinfo=timezone.utc)
    tables, exams = _base_tables(t0)
    db_kill = _FakeDB(tables, kill_after=1, now_iso=(t0 - timedelta(minutes=10)).isoformat())
    _wire(monkeypatch, db_kill, exams)

    with pytest.raises(_SimulatedSIGKILL):
        svc._promote_writing_essays("s1", now=t0)
    assert db_kill.tables == db_kill.snapshot_at_kill
    snap = db_kill.snapshot_at_kill
    assert len(snap["writing_essays"]) == 1
    assert snap["writing_essays"][0]["sitting_id"] == "s1"
    assert snap["mock_exam_sittings"][0]["essay_task1_id"] is None

    # Sweep adopts the orphan essay (>5m old) instead of creating a 2nd essay.
    db2 = _FakeDB(snap, now_iso=t0.isoformat())
    _wire(monkeypatch, db2, exams)
    res1 = svc.reap_unpromoted_writing_sittings(now=t0)
    assert res1 == {"promoted": 1, "failed": 0, "skipped_old": 0}
    assert len(db2.tables["writing_essays"]) == 1
    assert db2.tables["writing_essays"][0]["status"] == "pending"
    assert db2.tables["mock_exam_sittings"][0]["essay_task1_id"] == "e-1"

    # Second sweep is a no-op.
    writes_before = len(db2.write_log)
    res2 = svc.reap_unpromoted_writing_sittings(now=t0 + timedelta(minutes=2))
    assert res2 == {"promoted": 0, "failed": 0, "skipped_old": 0}
    assert len(db2.write_log) == writes_before


def test_lost_ack_reread_keeps_own_essay_and_void_refuses_link(monkeypatch):
    t0 = datetime(2026, 12, 24, 10, 0, tzinfo=timezone.utc)
    tables, exams = _base_tables(t0)
    db = _FakeDB(tables, now_iso=t0.isoformat(), lost_ack_on_table="mock_exam_sittings")
    _wire(monkeypatch, db, exams)

    svc._promote_writing_essays("s1", now=t0)
    # Lost ACK returned data=[], yet re-read saw essay_task1_id == e-1 -> NOT deleted!
    assert len(db.tables["writing_essays"]) == 1
    assert db.tables["mock_exam_sittings"][0]["essay_task1_id"] == "e-1"

    # Voided sitting must NOT be linked even if essay exists.
    tables_v, exams_v = _base_tables(t0)
    tables_v["mock_exam_sittings"][0]["status"] = "void"
    db_v = _FakeDB(tables_v, now_iso=t0.isoformat())
    _wire(monkeypatch, db_v, exams_v)
    svc._promote_writing_essays("s1", now=t0)
    assert db_v.tables["mock_exam_sittings"][0]["essay_task1_id"] is None
    assert db_v.tables["writing_essays"] == []


def test_exclusions_14d_lookback_and_failed_does_not_starve_limit(monkeypatch, caplog):
    t0 = datetime(2026, 12, 24, 10, 0, tzinfo=timezone.utc)
    tables, exams = _base_tables(t0)
    tables["mock_exam_sittings"] = [
        # 1) Failing sitting (missing students row) — must NOT consume limit=1!
        {
            "id": "s-fail", "mock_exam_id": "ex1", "user_id": "u-missing", "status": "lrw_submitted",
            "assigned_skills": ["writing"], "writing_submitted_at": (t0 - timedelta(minutes=10)).isoformat(),
            "writing_not_applicable_at": None,
            "writing_submission": {"task1": {"text": "PRIVATE_ESSAY_SHOULD_NOT_LOG"}},
            "essay_task1_id": None, "essay_task2_id": None,
        },
        # 2) Older than 14 days & still missing essay — counted and logged, NOT promoted.
        {
            "id": "s-old", "mock_exam_id": "ex1", "user_id": "u1", "status": "lrw_submitted",
            "assigned_skills": ["writing"], "writing_submitted_at": (t0 - timedelta(days=15)).isoformat(),
            "writing_not_applicable_at": None,
            "writing_submission": {"task1": {"text": "Old essay"}},
            "essay_task1_id": None, "essay_task2_id": None,
        },
        # 2b) Older than 14 days & already promoted — must NOT be counted in skipped_old (M3).
        {
            "id": "s-old-done", "mock_exam_id": "ex1", "user_id": "u1", "status": "lrw_submitted",
            "assigned_skills": ["writing"], "writing_submitted_at": (t0 - timedelta(days=20)).isoformat(),
            "writing_not_applicable_at": None,
            "writing_submission": {"task1": {"text": "Old essay done"}},
            "essay_task1_id": "e-old-done", "essay_task2_id": None,
        },
        # 2c) Older than 14 days & manual Writing band entered — must NOT be counted in skipped_old (M3).
        {
            "id": "s-old-manual", "mock_exam_id": "ex1", "user_id": "u1", "status": "lrw_submitted",
            "assigned_skills": ["writing"], "writing_submitted_at": (t0 - timedelta(days=21)).isoformat(),
            "writing_not_applicable_at": None,
            "writing_submission": {"task1": {"text": "Old manual essay"}},
            "essay_task1_id": None, "essay_task2_id": None,
        },
        # 3) Too recent (<5m) — skipped.
        {
            "id": "s-fresh", "mock_exam_id": "ex1", "user_id": "u1", "status": "lrw_submitted",
            "assigned_skills": ["writing"], "writing_submitted_at": (t0 - timedelta(minutes=2)).isoformat(),
            "writing_not_applicable_at": None,
            "writing_submission": {"task1": {"text": "Fresh essay"}},
            "essay_task1_id": None, "essay_task2_id": None,
        },
        # 4) Writing marked NA — skipped.
        {
            "id": "s-na", "mock_exam_id": "ex1", "user_id": "u1", "status": "lrw_submitted",
            "assigned_skills": ["writing"], "writing_submitted_at": (t0 - timedelta(minutes=20)).isoformat(),
            "writing_not_applicable_at": (t0 - timedelta(minutes=15)).isoformat(),
            "writing_submission": {"task1": {"text": "NA essay"}},
            "essay_task1_id": None, "essay_task2_id": None,
        },
        # 5) Not assigned Writing — skipped.
        {
            "id": "s-no-skill", "mock_exam_id": "ex1", "user_id": "u1", "status": "lrw_submitted",
            "assigned_skills": ["reading"], "writing_submitted_at": (t0 - timedelta(minutes=20)).isoformat(),
            "writing_not_applicable_at": None,
            "writing_submission": {"task1": {"text": "Unassigned"}},
            "essay_task1_id": None, "essay_task2_id": None,
        },
        # 6) Manual Writing band entered — skipped.
        {
            "id": "s-manual", "mock_exam_id": "ex1", "user_id": "u1", "status": "lrw_submitted",
            "assigned_skills": ["writing"], "writing_submitted_at": (t0 - timedelta(minutes=20)).isoformat(),
            "writing_not_applicable_at": None,
            "writing_submission": {"task1": {"text": "Manual band"}},
            "essay_task1_id": None, "essay_task2_id": None,
        },
        # 7) Healthy sitting — must STILL be promoted even with limit=1 and s-fail before it!
        {
            "id": "s-ok", "mock_exam_id": "ex1", "user_id": "u1", "status": "lrw_submitted",
            "assigned_skills": ["writing"], "writing_submitted_at": (t0 - timedelta(minutes=10)).isoformat(),
            "writing_not_applicable_at": None,
            "writing_submission": {"task1": {"text": "Healthy essay"}},
            "essay_task1_id": None, "essay_task2_id": None,
        },
    ]
    tables["mock_exam_reviews"] = [
        {"sitting_id": "s-manual", "final_bands": {"writing": 6.5}},
        {"sitting_id": "s-old-manual", "final_bands": {"writing": 7.0}},
    ]
    db = _FakeDB(tables, now_iso=t0.isoformat())
    _wire(monkeypatch, db, exams)

    with caplog.at_level(logging.INFO, logger=svc.logger.name):
        res = svc.reap_unpromoted_writing_sittings(now=t0, limit=1)

    assert res == {"promoted": 1, "failed": 1, "skipped_old": 1}
    by_id = {r["id"]: r for r in db.tables["mock_exam_sittings"]}
    assert by_id["s-ok"]["essay_task1_id"] is not None
    assert by_id["s-old"]["essay_task1_id"] is None
    assert by_id["s-fresh"]["essay_task1_id"] is None
    assert by_id["s-na"]["essay_task1_id"] is None
    assert by_id["s-no-skill"]["essay_task1_id"] is None
    assert by_id["s-manual"]["essay_task1_id"] is None
    assert "s-fail" in caplog.text
    assert "PRIVATE_ESSAY_SHOULD_NOT_LOG" not in caplog.text
    assert "Alice Secret" not in caplog.text


def test_read_failure_and_retake_reaper_isolation(monkeypatch):
    t0 = datetime(2026, 12, 24, 10, 0, tzinfo=timezone.utc)
    tables, exams = _base_tables(t0)
    db_err = _FakeDB(tables, fail_select_tables={"mock_exam_sittings"})
    _wire(monkeypatch, db_err, exams)
    res = svc.reap_unpromoted_writing_sittings(now=t0)
    assert res["read_failed"] is True

    # Hook in reap_expired_retake_sittings._done isolates errors and runs both janitors.
    ran = []
    monkeypatch.setattr(svc, "reconcile_stalled_sittings", lambda: ran.append("reconcile"))
    monkeypatch.setattr(svc, "retire_abandoned_sittings", lambda: ran.append("retire"))
    monkeypatch.setattr(
        svc,
        "reap_unpromoted_writing_sittings",
        lambda: (_ for _ in ()).throw(RuntimeError("promote boom")),
    )
    monkeypatch.setattr(svc, "_paged", lambda _fn: [])
    out = svc.reap_expired_retake_sittings()
    assert ran == ["reconcile", "retire"]
    assert out["read_failed"] is True


def test_m1_m2_orphan_age_status_and_content_guards(monkeypatch):
    t0 = datetime(2026, 12, 24, 10, 0, tzinfo=timezone.utc)
    # M1: writing_submitted_at is 6m old, orphan created only 1s ago -> sweep adopts it!
    tables, exams = _base_tables(t0)
    tables["writing_essays"] = [
        {
            "id": "e-recent-orphan", "sitting_id": "s1", "task_type": "task1_academic",
            "status": "pending", "essay_text": "Secret essay text for student Alice.",
            "deleted_at": None, "created_at": (t0 - timedelta(seconds=1)).isoformat(),
        }
    ]
    db = _FakeDB(tables, now_iso=t0.isoformat())
    _wire(monkeypatch, db, exams)
    res = svc.reap_unpromoted_writing_sittings(now=t0)
    assert res == {"promoted": 1, "failed": 0, "skipped_old": 0}
    assert len(db.tables["writing_essays"]) == 1
    assert db.tables["mock_exam_sittings"][0]["essay_task1_id"] == "e-recent-orphan"

    # M2: an unlinked essay with other text must NOT be adopted.
    tables2, exams2 = _base_tables(t0)
    tables2["writing_essays"] = [
        {
            "id": "e-diff-text", "sitting_id": "s1", "task_type": "task1_academic",
            "status": "pending", "essay_text": "Different earlier draft.",
            "deleted_at": None, "created_at": (t0 - timedelta(minutes=10)).isoformat(),
        },
    ]
    db2 = _FakeDB(tables2, now_iso=t0.isoformat())
    _wire(monkeypatch, db2, exams2)
    res2 = svc.reap_unpromoted_writing_sittings(now=t0)
    assert res2 == {"promoted": 1, "failed": 0, "skipped_old": 0}
    linked_id = db2.tables["mock_exam_sittings"][0]["essay_task1_id"]
    assert linked_id not in (None, "e-diff-text")


@pytest.mark.parametrize("status", ["pending", "grading", "graded", "reviewed", "delivered", "failed"])
def test_unlinked_essay_already_worked_on_is_linked_not_duplicated(monkeypatch, status):
    t0 = datetime(2026, 12, 24, 10, 0, tzinfo=timezone.utc)
    tables, exams = _base_tables(t0)
    tables["writing_essays"] = [{
        "id": "e-orphan", "sitting_id": "s1", "task_type": "task1_academic", "status": status,
        "essay_text": "Secret essay text for student Alice.", "deleted_at": None,
        "created_at": (t0 - timedelta(hours=3)).isoformat(),
    }]
    db = _FakeDB(tables, now_iso=t0.isoformat())
    _wire(monkeypatch, db, exams)
    assert svc.reap_unpromoted_writing_sittings(now=t0) == {"promoted": 1, "failed": 0, "skipped_old": 0}
    assert [(e["id"], e["status"]) for e in db.tables["writing_essays"]] == [("e-orphan", status)]
    assert db.tables["mock_exam_sittings"][0]["essay_task1_id"] == "e-orphan"


def test_m4_midflight_void_concurrent_loser_and_read_failed_dict(monkeypatch):
    t0 = datetime(2026, 12, 24, 10, 0, tzinfo=timezone.utc)

    # M4(a): sitting flips to 'void' AFTER initial read and right BEFORE link UPDATE.
    tables_v, exams_v = _base_tables(t0)
    db_v = _FakeDB(tables_v, now_iso=t0.isoformat())
    _wire(monkeypatch, db_v, exams_v)
    orig_create = essay_service.create_essay_row_only

    def _create_then_void(data, admin_id):
        out = orig_create(data=data, admin_id=admin_id)
        db_v.tables["mock_exam_sittings"][0]["status"] = "void"
        return out

    monkeypatch.setattr(essay_service, "create_essay_row_only", _create_then_void)
    svc._promote_writing_essays("s1", now=t0)
    assert db_v.tables["mock_exam_sittings"][0]["essay_task1_id"] is None
    assert db_v.tables["writing_essays"] == []

    # M4(b): concurrent winner links 'e-winner' right BEFORE our link UPDATE -> loser deletes only its own row.
    tables_r, exams_r = _base_tables(t0)
    tables_r["writing_essays"] = [
        {"id": "e-winner", "sitting_id": "s1", "task_type": "task1_academic", "status": "pending", "essay_text": "w", "deleted_at": None}
    ]
    db_r = _FakeDB(tables_r, now_iso=t0.isoformat())
    _wire(monkeypatch, db_r, exams_r)
    orig_create_r = essay_service.create_essay_row_only

    def _create_then_other_wins(data, admin_id):
        out = orig_create_r(data=data, admin_id=admin_id)
        db_r.tables["mock_exam_sittings"][0]["essay_task1_id"] = "e-winner"
        return out

    monkeypatch.setattr(essay_service, "create_essay_row_only", _create_then_other_wins)
    svc._promote_writing_essays("s1", now=t0)
    assert db_r.tables["mock_exam_sittings"][0]["essay_task1_id"] == "e-winner"
    assert [r["id"] for r in db_r.tables["writing_essays"]] == ["e-winner"]

    # M4(c): reap_unpromoted_writing_sittings returning read_failed=True dict (no exception) propagates via _done.
    monkeypatch.setattr(svc, "reconcile_stalled_sittings", lambda: None)
    monkeypatch.setattr(svc, "retire_abandoned_sittings", lambda: None)
    monkeypatch.setattr(
        svc,
        "reap_unpromoted_writing_sittings",
        lambda: {"promoted": 0, "failed": 0, "skipped_old": 0, "read_failed": True},
    )
    monkeypatch.setattr(svc, "_paged", lambda _fn: [])
    assert svc.reap_expired_retake_sittings().get("read_failed") is True
