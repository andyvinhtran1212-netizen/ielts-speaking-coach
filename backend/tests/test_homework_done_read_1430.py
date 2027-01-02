"""Tests for 1430 (HOMEWORK-ROOM-DONE-1 · D-1909): homework completion read endpoints.

Covers BOTH Listening and Reading for all 7 required states:
1. submitted (with ledger recorded) — returns latest submitted attempt_id, submitted_at,
   class_result_recorded=True, and NO score field.
2. not started — returns {"attempt": None}.
3. in progress only — returns {"attempt": None}.
4. another learner's class_item — returns {"attempt": None} BEFORE reading attempts table.
5. mismatched test_id (or skill) — returns {"attempt": None} BEFORE reading attempts table.
6. submitted but ledger not yet recorded (submitted_at is None) — class_result_recorded=False.
7. ledger read error — returns 200 with class_result_recorded=False (never raises).

Also proves the ledger invariant required by 1430.md line 19:
- Submitting a second attempt NEVER overwrites score or submitted_at on class_assignment_items,
  both for Listening and for Reading (whether attempt 1 was already recorded or reconciled later).
"""

from __future__ import annotations

from unittest.mock import AsyncMock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from routers import reading_student as reading_mod
from routers.listening import attempts as listening_mod
from services import class_assignment_service as cas
from tests._commerce_fake_db import FakeDB, _Query

USER_A = "11111111-1111-1111-1111-11111111111a"
USER_B = "22222222-2222-2222-2222-22222222222b"
STU_A = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1"
STU_B = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbb2"
LIS_TEST_ID = "33333333-3333-3333-3333-333333333331"
LIS_OTHER_TEST_ID = "33333333-3333-3333-3333-333333333332"
RDG_TEST_UUID = "44444444-4444-4444-4444-444444444441"
RDG_OTHER_TEST_UUID = "44444444-4444-4444-4444-444444444442"
RDG_TEST_CODE = "RD-CAM19-T1"
ASSIGN_LIS = "55555555-5555-5555-5555-555555555551"
ASSIGN_RDG = "55555555-5555-5555-5555-555555555552"
ITEM_A_LIS = "66666666-6666-6666-6666-666666666661"
ITEM_B_LIS = "66666666-6666-6666-6666-666666666662"
ITEM_A_RDG = "66666666-6666-6666-6666-666666666663"
ITEM_B_RDG = "66666666-6666-6666-6666-666666666664"
COHORT_ID = "77777777-7777-7777-7777-777777777771"
T1 = "2026-12-30T10:00:00+00:00"
T2 = "2026-12-30T12:00:00+00:00"


class _HwFakeDB(FakeDB):
    def __init__(self, tables, *, fail_ledger_read: bool = False, fail_table: str | None = None):
        super().__init__(tables=tables)
        self.fail_ledger_read = fail_ledger_read
        self.fail_table = fail_table
        self.queried_tables: list[str] = []

    def table(self, name):
        self.queried_tables.append(name)
        db_ref = self

        class _Q(_Query):
            def __init__(self):
                super().__init__(db_ref, name)
                self._selected_cols = ""
                self._range = None

            def select(self, cols="*", **_kw):
                self._selected_cols = cols
                return super().select(cols)

            def is_(self, key, val):
                if val == "null":
                    self._filters.append(lambda row, k=key: row.get(k) is None)
                else:
                    self._filters.append(lambda row, k=key, v=val: row.get(k) == v)
                return self

            def or_(self, filters):
                if filters == "programme_id.eq.blackeye-v5-upper-listening,metadata->blackeye.not.is.null":
                    self._filters.append(
                        lambda row: row.get("programme_id") == "blackeye-v5-upper-listening"
                        or (isinstance(row.get("metadata"), dict) and row["metadata"].get("blackeye") is not None)
                    )
                    return self
                return super().or_(filters)

            def range(self, start, end):
                self._range = (start, end)
                return self

            def execute(self):
                if name == db_ref.fail_table:
                    raise RuntimeError("database unavailable")
                if (
                    db_ref.fail_ledger_read
                    and name == "class_assignment_items"
                    and self._selected_cols.strip() == "submitted_at"
                ):
                    raise RuntimeError("ledger read unavailable")
                res = super().execute()
                if self._range is not None and isinstance(res.data, list):
                    s, e = self._range
                    res.data = res.data[s:e + 1]
                return res

        return _Q()


def _base_tables(*, skill: str, item_a_submitted_at=None, attempts=None):
    is_lis = skill == "listening"
    assign_id = ASSIGN_LIS if is_lis else ASSIGN_RDG
    item_a = ITEM_A_LIS if is_lis else ITEM_A_RDG
    item_b = ITEM_B_LIS if is_lis else ITEM_B_RDG
    content_id = LIS_TEST_ID if is_lis else RDG_TEST_UUID
    att_table = "listening_test_attempts" if is_lis else "reading_test_attempts"
    return {
        "students": [
            {"id": STU_A, "user_id": USER_A, "cohort_id": COHORT_ID},
            {"id": STU_B, "user_id": USER_B, "cohort_id": COHORT_ID},
        ],
        "cohorts": [{"id": COHORT_ID, "archived_at": None}],
        "class_assignments": [{
            "id": assign_id,
            "cohort_id": COHORT_ID,
            "skill": skill,
            "content_id": content_id,
            "due_at": None,
            "content_config": {},
        }],
        "class_assignment_items": [
            {
                "id": item_a,
                "assignment_id": assign_id,
                "student_id": STU_A,
                "submitted_at": item_a_submitted_at,
                "score": 6.5 if item_a_submitted_at else None,
                "artifact_kind": None,
                "artifact_id": None,
            },
            {
                "id": item_b,
                "assignment_id": assign_id,
                "student_id": STU_B,
                "submitted_at": T1,
                "score": 7.0,
                "artifact_kind": None,
                "artifact_id": None,
            },
        ],
        "reading_tests": [{"id": RDG_TEST_UUID, "test_id": RDG_TEST_CODE, "status": "published"}],
        "listening_tests": [{"id": LIS_TEST_ID, "programme_id": None, "metadata": {}}],
        att_table: list(attempts or []),
    }


def _client(monkeypatch, skill: str, db, *, user_id: str = USER_A):
    app = FastAPI()
    if skill == "listening":
        monkeypatch.setattr(listening_mod, "supabase_admin", db)
        monkeypatch.setattr(listening_mod, "_require_auth", AsyncMock(return_value={"id": user_id}))
        app.include_router(listening_mod.user_router)
    else:
        monkeypatch.setattr(reading_mod, "supabase_admin", db)
        monkeypatch.setattr(reading_mod, "_require_auth", AsyncMock(return_value={"id": user_id}))
        app.include_router(reading_mod.router)
    return TestClient(app)


def _url(skill: str, test_ref: str, class_item: str | None = None) -> str:
    base = (
        f"/api/listening/tests/{test_ref}/attempts/homework-done"
        if skill == "listening"
        else f"/api/reading/test/{test_ref}/attempts/homework-done"
    )
    return f"{base}?class_item={class_item}" if class_item is not None else base


@pytest.mark.parametrize("skill", ["listening", "reading"])
def test_homework_done_requires_class_item_query_param(monkeypatch, skill):
    db = _HwFakeDB(_base_tables(skill=skill))
    test_ref = LIS_TEST_ID if skill == "listening" else RDG_TEST_CODE
    r = _client(monkeypatch, skill, db).get(_url(skill, test_ref))
    assert r.status_code == 422


@pytest.mark.parametrize("skill", ["listening", "reading"])
def test_submitted_returns_latest_without_score_and_private_no_store(monkeypatch, skill):
    is_lis = skill == "listening"
    item_a = ITEM_A_LIS if is_lis else ITEM_A_RDG
    test_uuid = LIS_TEST_ID if is_lis else RDG_TEST_UUID
    test_ref = LIS_TEST_ID if is_lis else RDG_TEST_CODE
    db = _HwFakeDB(_base_tables(
        skill=skill,
        item_a_submitted_at=T1,
        attempts=[
            {
                "id": "att-1", "user_id": USER_A, "test_id": test_uuid,
                "class_assignment_item_id": item_a, "status": "submitted",
                "sitting_id": None, "submitted_at": T1, "score": 28, "band_estimate": 6.5,
            },
            {
                "id": "att-2", "user_id": USER_A, "test_id": test_uuid,
                "class_assignment_item_id": item_a, "status": "submitted",
                "sitting_id": None, "submitted_at": T2, "score": 36, "band_estimate": 8.5,
            },
            # Sealed mock attempt on same test/user must be ignored.
            {
                "id": "att-mock", "user_id": USER_A, "test_id": test_uuid,
                "class_assignment_item_id": item_a, "status": "submitted",
                "sitting_id": "mock-sit-1", "submitted_at": "2026-12-31T00:00:00+00:00",
                "score": 40, "band_estimate": 9.0,
            },
        ],
    ))
    r = _client(monkeypatch, skill, db).get(_url(skill, test_ref, item_a))
    assert r.status_code == 200
    assert r.headers.get("cache-control") == "private, no-store"
    body = r.json()
    assert body == {
        "attempt": {
            "attempt_id": "att-2",
            "submitted_at": T2,
            "class_result_recorded": True,
        }
    }
    assert "score" not in body["attempt"] and "band_estimate" not in body["attempt"]


@pytest.mark.parametrize("skill", ["listening", "reading"])
def test_not_started_and_in_progress_return_none(monkeypatch, skill):
    is_lis = skill == "listening"
    item_a = ITEM_A_LIS if is_lis else ITEM_A_RDG
    test_uuid = LIS_TEST_ID if is_lis else RDG_TEST_UUID
    test_ref = LIS_TEST_ID if is_lis else RDG_TEST_CODE

    # Not started
    db_empty = _HwFakeDB(_base_tables(skill=skill, attempts=[]))
    assert _client(monkeypatch, skill, db_empty).get(_url(skill, test_ref, item_a)).json() == {"attempt": None}

    # In progress only (and abandoned)
    db_open = _HwFakeDB(_base_tables(
        skill=skill,
        attempts=[
            {
                "id": "att-open", "user_id": USER_A, "test_id": test_uuid,
                "class_assignment_item_id": item_a, "status": "in_progress",
                "sitting_id": None, "submitted_at": None,
            },
            {
                "id": "att-ab", "user_id": USER_A, "test_id": test_uuid,
                "class_assignment_item_id": item_a, "status": "abandoned",
                "sitting_id": None, "submitted_at": None,
            },
        ],
    ))
    assert _client(monkeypatch, skill, db_open).get(_url(skill, test_ref, item_a)).json() == {"attempt": None}


@pytest.mark.parametrize("skill", ["listening", "reading"])
def test_other_learners_item_returns_none_before_querying_attempts(monkeypatch, skill):
    is_lis = skill == "listening"
    item_b = ITEM_B_LIS if is_lis else ITEM_B_RDG
    test_uuid = LIS_TEST_ID if is_lis else RDG_TEST_UUID
    test_ref = LIS_TEST_ID if is_lis else RDG_TEST_CODE
    att_table = "listening_test_attempts" if is_lis else "reading_test_attempts"
    db = _HwFakeDB(_base_tables(
        skill=skill,
        attempts=[{
            "id": "att-b", "user_id": USER_B, "test_id": test_uuid,
            "class_assignment_item_id": item_b, "status": "submitted",
            "sitting_id": None, "submitted_at": T1,
        }],
    ))
    r = _client(monkeypatch, skill, db, user_id=USER_A).get(_url(skill, test_ref, item_b))
    assert r.status_code == 200
    assert r.json() == {"attempt": None}
    assert att_table not in db.queried_tables


@pytest.mark.parametrize("skill", ["listening", "reading"])
def test_mismatched_test_returns_none_before_querying_attempts(monkeypatch, skill):
    is_lis = skill == "listening"
    item_a = ITEM_A_LIS if is_lis else ITEM_A_RDG
    test_uuid = LIS_TEST_ID if is_lis else RDG_TEST_UUID
    att_table = "listening_test_attempts" if is_lis else "reading_test_attempts"
    tables = _base_tables(
        skill=skill,
        item_a_submitted_at=T1,
        attempts=[{
            "id": "att-a", "user_id": USER_A, "test_id": test_uuid,
            "class_assignment_item_id": item_a, "status": "submitted",
            "sitting_id": None, "submitted_at": T1,
        }],
    )
    if is_lis:
        other_ref = LIS_OTHER_TEST_ID
    else:
        other_ref = "RD-OTHER-T2"
        tables["reading_tests"].append({"id": RDG_OTHER_TEST_UUID, "test_id": other_ref, "status": "published"})
    db = _HwFakeDB(tables)
    r = _client(monkeypatch, skill, db, user_id=USER_A).get(_url(skill, other_ref, item_a))
    assert r.status_code == 200
    assert r.json() == {"attempt": None}
    assert att_table not in db.queried_tables


@pytest.mark.parametrize("skill", ["listening", "reading"])
def test_submitted_but_ledger_unrecorded_and_ledger_read_error(monkeypatch, skill):
    is_lis = skill == "listening"
    item_a = ITEM_A_LIS if is_lis else ITEM_A_RDG
    test_uuid = LIS_TEST_ID if is_lis else RDG_TEST_UUID
    test_ref = LIS_TEST_ID if is_lis else RDG_TEST_CODE
    attempts = [{
        "id": "att-1", "user_id": USER_A, "test_id": test_uuid,
        "class_assignment_item_id": item_a, "status": "submitted",
        "sitting_id": None, "submitted_at": T1, "score": 30, "band_estimate": 7.0,
    }]

    # Case 6: submitted, ledger row still has submitted_at=None.
    db_unrec = _HwFakeDB(_base_tables(skill=skill, item_a_submitted_at=None, attempts=attempts))
    r_unrec = _client(monkeypatch, skill, db_unrec).get(_url(skill, test_ref, item_a))
    assert r_unrec.status_code == 200
    assert r_unrec.json() == {
        "attempt": {"attempt_id": "att-1", "submitted_at": T1, "class_result_recorded": False}
    }

    # Case 7: ledger read raises -> returns 200 with class_result_recorded=False, never 500.
    db_err = _HwFakeDB(_base_tables(skill=skill, item_a_submitted_at=T1, attempts=attempts), fail_ledger_read=True)
    r_err = _client(monkeypatch, skill, db_err).get(_url(skill, test_ref, item_a))
    assert r_err.status_code == 200
    assert r_err.json() == {
        "attempt": {"attempt_id": "att-1", "submitted_at": T1, "class_result_recorded": False}
    }


@pytest.mark.parametrize("skill", ["listening", "reading"])
@pytest.mark.parametrize("table", ["students", "class_assignment_items", "class_assignments", "attempts"])
def test_failed_read_is_an_error_not_an_answer_of_nothing_submitted(monkeypatch, skill, table):
    is_lis = skill == "listening"
    item_a = ITEM_A_LIS if is_lis else ITEM_A_RDG
    att_table = "listening_test_attempts" if is_lis else "reading_test_attempts"
    db = _HwFakeDB(
        _base_tables(skill=skill, item_a_submitted_at=T1, attempts=[{
            "id": "att-1", "user_id": USER_A, "test_id": LIS_TEST_ID if is_lis else RDG_TEST_UUID,
            "class_assignment_item_id": item_a, "status": "submitted",
            "sitting_id": None, "submitted_at": T1,
        }]),
        fail_table=att_table if table == "attempts" else table,
    )
    client = _client(monkeypatch, skill, db)
    with pytest.raises(RuntimeError, match="database unavailable"):
        client.get(_url(skill, LIS_TEST_ID if is_lis else RDG_TEST_CODE, item_a))


@pytest.mark.parametrize("skill", ["listening", "reading"])
def test_second_submitted_attempt_never_changes_assignment_score_or_time(skill):
    """Invariant required by 1430.md line 19 for both Listening and Reading."""
    is_lis = skill == "listening"
    item_a = ITEM_A_LIS if is_lis else ITEM_A_RDG
    test_uuid = LIS_TEST_ID if is_lis else RDG_TEST_UUID
    att_table = "listening_test_attempts" if is_lis else "reading_test_attempts"
    expected_kind = "listening_attempt" if is_lis else "reading_attempt"

    # Sub-case A: attempt 1 recorded first; attempt 2 submitted later; reconcile re-runs.
    db_a = _HwFakeDB(_base_tables(
        skill=skill,
        item_a_submitted_at=None,
        attempts=[{
            "id": "att-1", "user_id": USER_A, "test_id": test_uuid,
            "class_assignment_item_id": item_a, "status": "submitted",
            "sitting_id": None, "submitted_at": T1, "band_estimate": 6.5,
        }],
    ))
    assignments = db_a.tables["class_assignments"]
    assert cas.reconcile_test_attempts(db_a, assignments, student_id=STU_A) == 1
    row_after_1 = next(r for r in db_a.tables["class_assignment_items"] if r["id"] == item_a)
    assert (row_after_1["submitted_at"], row_after_1["score"], row_after_1["artifact_id"], row_after_1["artifact_kind"]) == (
        T1, 6.5, "att-1", expected_kind,
    )

    db_a.tables[att_table].append({
        "id": "att-2", "user_id": USER_A, "test_id": test_uuid,
        "class_assignment_item_id": item_a, "status": "submitted",
        "sitting_id": None, "submitted_at": T2, "band_estimate": 8.5,
    })
    assert cas.reconcile_test_attempts(db_a, assignments, student_id=STU_A) == 0
    row_after_2 = next(r for r in db_a.tables["class_assignment_items"] if r["id"] == item_a)
    assert (row_after_2["submitted_at"], row_after_2["score"], row_after_2["artifact_id"]) == (T1, 6.5, "att-1")

    # Sub-case B: both attempts already submitted before reconcile ever runs -> earliest wins.
    db_b = _HwFakeDB(_base_tables(
        skill=skill,
        item_a_submitted_at=None,
        attempts=[
            {
                "id": "att-2", "user_id": USER_A, "test_id": test_uuid,
                "class_assignment_item_id": item_a, "status": "submitted",
                "sitting_id": None, "submitted_at": T2, "band_estimate": 8.5,
            },
            {
                "id": "att-1", "user_id": USER_A, "test_id": test_uuid,
                "class_assignment_item_id": item_a, "status": "submitted",
                "sitting_id": None, "submitted_at": T1, "band_estimate": 6.0,
            },
        ],
    ))
    assert cas.reconcile_test_attempts(db_b, db_b.tables["class_assignments"], student_id=STU_A) == 1
    row_b = next(r for r in db_b.tables["class_assignment_items"] if r["id"] == item_a)
    assert (row_b["submitted_at"], row_b["score"], row_b["artifact_id"]) == (T1, 6.0, "att-1")
