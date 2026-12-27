"""Mục 1156 · D-1513 (ITEM-LEDGER-BACKFILL-1) behavioral tests.

Simulates PostgREST bulk-upsert union-of-columns NULLing semantics so a row
missing a column in a mixed batch would genuinely be overwritten with NULL.
"""

from __future__ import annotations

import asyncio
import copy
from unittest.mock import AsyncMock, patch

import pytest
from fastapi import HTTPException

from services import mock_correction_service as mcs

SUBMITTED_AT = "2026-12-20T05:00:00+00:00"
USER_ID = "u-1156"
ATTEMPT_ID = "att-1156"
TEST_ID = "test-1156"


class _Res:
    def __init__(self, data):
        self.data = data


class _Query:
    def __init__(self, db: "_PostgrestFakeDB", table: str):
        self.db = db
        self.table = table
        self.op = "select"
        self.payload = None
        self.filters = []
        self.cap = None

    def select(self, *_a, **_k):
        self.op = "select"
        return self

    def upsert(self, payload, *, on_conflict: str | None = None):
        self.op = "upsert"
        self.payload = copy.deepcopy(payload)
        self.on_conflict = on_conflict
        return self

    def eq(self, col, val):
        self.filters.append(lambda r: r.get(col) == val)
        return self

    def limit(self, n):
        self.cap = n
        return self

    def execute(self):
        if self.op == "select":
            self.db.reads.append(self.table)
            if self.table in self.db.fail_reads:
                raise RuntimeError(f"read failed: {self.table}")
            rows = [copy.deepcopy(r) for r in self.db.tables.get(self.table, []) if all(f(r) for f in self.filters)]
            if self.cap is not None:
                rows = rows[:self.cap]
            return _Res(rows)

        # Upsert with PostgREST union-of-columns semantics!
        self.db.upserts.append((self.table, copy.deepcopy(self.payload)))
        if self.db.fail_upsert_count > 0:
            self.db.fail_upsert_count -= 1
            raise RuntimeError("transient upsert failure")
        incoming = self.payload if isinstance(self.payload, list) else [self.payload]
        if not incoming:
            return _Res([])
        all_cols = set().union(*(r.keys() for r in incoming))
        conflict_cols = [c.strip() for c in (self.on_conflict or "").split(",") if c.strip()]
        table_rows = self.db.tables.setdefault(self.table, [])
        for raw_row in incoming:
            # PostgREST fills columns missing from an individual dict in a bulk upsert with NULL.
            row = {col: raw_row.get(col, None) for col in all_cols}
            match = next(
                (t for t in table_rows if conflict_cols and all(t.get(c) == row.get(c) for c in conflict_cols)),
                None,
            )
            if match is not None:
                match.update(row)
            else:
                table_rows.append(row)
        return _Res(copy.deepcopy(incoming))


class _PostgrestFakeDB:
    def __init__(self, tables: dict[str, list[dict]], *, fail_reads: set[str] | None = None):
        self.tables = tables
        self.fail_reads = fail_reads or set()
        self.reads: list[str] = []
        self.upserts: list[tuple[str, list[dict]]] = []
        self.fail_upsert_count = 0
        self.rpc_calls: list[tuple[str, dict]] = []
        self.rpc_handler = None

    def table(self, name: str) -> _Query:
        return _Query(self, name)

    def rpc(self, name: str, params: dict):
        self.rpc_calls.append((name, copy.deepcopy(params)))
        db = self

        class _Call:
            def execute(self):
                if db.rpc_handler is None:
                    raise AssertionError("rpc_handler not set")
                return _Res(db.rpc_handler(name, params))

        return _Call()


def _attempt(skill: str = "reading") -> dict:
    return {
        "id": ATTEMPT_ID,
        "user_id": USER_ID,
        "test_id": TEST_ID,
        "status": "submitted",
        "submitted_at": SUBMITTED_AT,
        "grading_details": [
            {"q_num": 1, "correct": False, "user_answer": "wrong"},
            {"q_num": 2, "correct": True, "user_answer": "A"},
            {"q_num": 3, "correct": True, "user_answer": "B"},
            {"q_num": 4, "correct": False, "user_answer": "C"},
            {"q_num": 5, "correct": True, "user_answer": "self", "self_check": True},
        ],
    }


def test_repair_mixed_batch_preserves_existing_object_id_and_learner_columns():
    fk = "reading_attempt_id"
    db = _PostgrestFakeDB({
        "mock_item_attempts": [
            # Q2: existing object_id MUST be preserved (not NULLed, not overwritten) + learner columns kept.
            {
                "learner_id": USER_ID, "skill": "reading", fk: ATTEMPT_ID,
                "question_number": 2, "object_id": "obj-2-existing",
                "is_correct": None, "first_answer": "X",
                "post_test_confidence": 4, "pre_reveal_self_attribution": ["guessed"],
            },
            # Q3: is_correct already set, object_id missing -> fill object_id.
            {
                "learner_id": USER_ID, "skill": "reading", fk: ATTEMPT_ID,
                "question_number": 3, "object_id": None,
                "is_correct": True, "score_awarded": 1,
            },
            # Q4: already complete -> must not be re-upserted.
            {
                "learner_id": USER_ID, "skill": "reading", fk: ATTEMPT_ID,
                "question_number": 4, "object_id": "obj-4-ok",
                "is_correct": False, "score_awarded": 0,
            },
        ],
    })
    with patch.object(mcs, "supabase_admin", db):
        assert mcs.repair_item_observations(
            "reading",
            _attempt("reading"),
            object_ids={1: "obj-1", 2: "obj-2-new", 3: "obj-3", 4: "obj-4-new"},
        ) is True

    assert len(db.upserts) == 1
    sent_rows = db.upserts[0][1]
    assert {r["question_number"] for r in sent_rows} == {1, 2, 3}
    # Uniform column set across every row in the upsert batch.
    assert len({frozenset(r.keys()) for r in sent_rows}) == 1

    by_q = {r["question_number"]: r for r in db.tables["mock_item_attempts"]}
    assert by_q[1]["object_id"] == "obj-1" and by_q[1]["submitted_at"] == SUBMITTED_AT
    assert by_q[2]["object_id"] == "obj-2-existing"
    assert by_q[2]["is_correct"] is True and by_q[2]["score_awarded"] == 1
    assert by_q[2]["first_answer"] == "X"
    assert by_q[2]["post_test_confidence"] == 4
    assert by_q[2]["pre_reveal_self_attribution"] == ["guessed"]
    assert by_q[3]["object_id"] == "obj-3" and by_q[3]["is_correct"] is True
    assert by_q[4]["object_id"] == "obj-4-ok"
    assert 5 not in by_q


def test_repair_anonymous_attempt_writes_nothing():
    db = _PostgrestFakeDB({})
    anon = {**_attempt(), "user_id": None}
    with patch.object(mcs, "supabase_admin", db):
        assert mcs.repair_item_observations("reading", anon) is False
    assert db.reads == [] and db.upserts == []


def test_finalize_item_observations_retries_once_on_failure():
    db = _PostgrestFakeDB({})
    db.fail_upsert_count = 1
    with patch.object(mcs, "supabase_admin", db), \
         patch.object(mcs, "_current_explanation_rows", return_value=[{"question_number": 1, "object_id": "o1"}]):
        assert mcs.finalize_item_observations("listening", _attempt("listening"), _attempt("listening")["grading_details"]) is True
    assert len(db.upserts) == 2

    db2 = _PostgrestFakeDB({})
    db2.fail_upsert_count = 2
    with patch.object(mcs, "supabase_admin", db2), \
         patch.object(mcs, "_current_explanation_rows", return_value=[]):
        assert mcs.finalize_item_observations("listening", _attempt("listening"), _attempt("listening")["grading_details"]) is False
    assert len(db2.upserts) == 2


def test_record_correction_event_backfills_from_access_items_and_retries_same_event_id():
    attempt = _attempt("reading")
    access = {
        "allowed": True,
        "items": {
            1: {"object_id": "obj-from-access"},
        },
    }
    db = _PostgrestFakeDB({"mock_item_attempts": []})
    calls = {"n": 0}

    def _rpc(_name, params):
        calls["n"] += 1
        if calls["n"] == 1:
            raise RuntimeError("mock_correction_item_not_found")
        assert params["p_event_id"] == "evt-1"
        return {"state": "evidence_attempted"}

    db.rpc_handler = _rpc
    with patch.object(mcs, "supabase_admin", db), \
         patch.object(mcs, "fetch_owned_submitted_attempt", return_value=attempt), \
         patch.object(mcs, "explanation_access", return_value=access), \
         patch.object(mcs, "_current_explanation_rows", side_effect=AssertionError("must not call")):
        out = mcs.record_correction_event(
            "reading", ATTEMPT_ID, USER_ID, 1,
            event_id="evt-1", event_name="hint_revealed", payload={"hint_type": "location"},
        )
    assert out == {"state": "evidence_attempted"}
    assert [p["p_event_id"] for _n, p in db.rpc_calls] == ["evt-1", "evt-1"]
    assert db.tables["mock_item_attempts"][0]["object_id"] == "obj-from-access"


def test_record_correction_event_normal_path_adds_zero_reads_and_repair_error_maps_temp():
    attempt = _attempt("reading")
    access = {"allowed": True, "items": {1: {"object_id": "obj-1"}}}

    # Normal path: zero extra table reads or upserts.
    db_ok = _PostgrestFakeDB({})
    db_ok.rpc_handler = lambda _n, _p: {"state": "ok"}
    with patch.object(mcs, "supabase_admin", db_ok), \
         patch.object(mcs, "fetch_owned_submitted_attempt", return_value=attempt), \
         patch.object(mcs, "explanation_access", return_value=access):
        assert mcs.record_correction_event(
            "reading", ATTEMPT_ID, USER_ID, 1,
            event_id="evt-ok", event_name="hint_revealed", payload={"hint_type": "location"},
        ) == {"state": "ok"}
    assert db_ok.reads == [] and db_ok.upserts == []

    # Repair fails -> temporary CorrectionError (not NotFoundError).
    db_fail = _PostgrestFakeDB({}, fail_reads={"mock_item_attempts"})
    db_fail.rpc_handler = lambda _n, _p: (_ for _ in ()).throw(RuntimeError("P0002 item_not_found"))
    with patch.object(mcs, "supabase_admin", db_fail), \
         patch.object(mcs, "fetch_owned_submitted_attempt", return_value=attempt), \
         patch.object(mcs, "explanation_access", return_value=access):
        with pytest.raises(mcs.CorrectionError, match="Không ghi được tiến trình sửa bài."):
            mcs.record_correction_event(
                "reading", ATTEMPT_ID, USER_ID, 1,
                event_id="evt-fail", event_name="hint_revealed", payload={"hint_type": "location"},
            )

    # Repair succeeds, RPC still says item_not_found -> NotFoundError.
    db_still = _PostgrestFakeDB({"mock_item_attempts": []})
    db_still.rpc_handler = lambda _n, _p: (_ for _ in ()).throw(RuntimeError("mock_correction_item_not_found"))
    with patch.object(mcs, "supabase_admin", db_still), \
         patch.object(mcs, "fetch_owned_submitted_attempt", return_value=attempt), \
         patch.object(mcs, "explanation_access", return_value=access):
        with pytest.raises(mcs.NotFoundError, match="Không tìm thấy item đã nộp"):
            mcs.record_correction_event(
                "reading", ATTEMPT_ID, USER_ID, 1,
                event_id="evt-still", event_name="hint_revealed", payload={"hint_type": "location"},
            )
    assert len(db_still.rpc_calls) == 2


def test_resubmit_reading_and_listening_repair_best_effort_without_changing_response():
    from routers import reading_student
    from routers.listening import attempts as listening_attempts

    # Reading sealed mock re-submit: receipt fields untouched even if repair fails.
    r_attempt = {**_attempt("reading"), "sitting_id": "sit-1"}
    with patch.object(reading_student, "_fetch_attempt_owned", return_value=r_attempt), \
         patch.object(reading_student, "bind_owned_attempt", lambda _a: None), \
         patch("services.mock_exam_service.is_sealed", return_value=True), \
         patch.object(mcs, "capture_required_envelope", return_value=None), \
         patch.object(mcs, "repair_item_observations", side_effect=RuntimeError("boom")) as repair_r:
        receipt = reading_student._submit_reading_test_attempt_sync(ATTEMPT_ID, None, {"id": USER_ID}, None)
    assert receipt == {"received": True, "sitting_id": "sit-1", "sealed": True}
    repair_r.assert_called_once_with("reading", r_attempt)

    # Reading non-sealed re-submit: still 422 even if repair fails.
    r_plain = {**_attempt("reading"), "sitting_id": None}
    with patch.object(reading_student, "_fetch_attempt_owned", return_value=r_plain), \
         patch.object(reading_student, "bind_owned_attempt", lambda _a: None), \
         patch.object(mcs, "repair_item_observations", side_effect=RuntimeError("boom")):
        with pytest.raises(HTTPException) as exc_r:
            reading_student._submit_reading_test_attempt_sync(ATTEMPT_ID, None, {"id": USER_ID}, None)
    assert exc_r.value.status_code == 422

    # Listening sealed mock re-submit: receipt fields untouched even if repair fails.
    l_attempt = {**_attempt("listening"), "sitting_id": "sit-1"}
    with patch.object(listening_attempts, "_require_auth", AsyncMock(return_value={"id": USER_ID})), \
         patch.object(listening_attempts, "_fetch_attempt_or_404", return_value=l_attempt), \
         patch.object(listening_attempts, "bind_owned_attempt", lambda _a: None), \
         patch.object(listening_attempts.blackeye, "attempt_is_blackeye", return_value=False), \
         patch.object(listening_attempts, "_mock_sealed", return_value=True), \
         patch.object(mcs, "capture_required_envelope", return_value=None), \
         patch.object(mcs, "repair_item_observations", side_effect=RuntimeError("boom")) as repair_l:
        l_receipt = asyncio.run(
            listening_attempts.submit_listening_test_attempt(ATTEMPT_ID, authorization="Bearer test")
        )
    assert l_receipt == {"received": True, "sitting_id": "sit-1", "sealed": True}
    repair_l.assert_called_once_with("listening", l_attempt)

    # Listening non-sealed re-submit: still 422 even if repair fails.
    l_plain = {**_attempt("listening"), "sitting_id": None}
    with patch.object(listening_attempts, "_require_auth", AsyncMock(return_value={"id": USER_ID})), \
         patch.object(listening_attempts, "_fetch_attempt_or_404", return_value=l_plain), \
         patch.object(listening_attempts, "bind_owned_attempt", lambda _a: None), \
         patch.object(listening_attempts.blackeye, "attempt_is_blackeye", return_value=False), \
         patch.object(listening_attempts, "_mock_sealed", return_value=False), \
         patch.object(mcs, "repair_item_observations", side_effect=RuntimeError("boom")) as repair_l2:
        with pytest.raises(HTTPException) as exc_l:
            asyncio.run(
                listening_attempts.submit_listening_test_attempt(ATTEMPT_ID, authorization="Bearer test")
            )
    assert exc_l.value.status_code == 422
    repair_l2.assert_called_once_with("listening", l_plain)


def test_resubmitting_a_programme_form_keeps_unscored_items_out_of_the_ledger():
    from routers.listening import attempts as listening_attempts

    details = [
        {"q_num": 1, "correct": None, "state": "unscored", "user_answer": "a free answer"},
        {"q_num": 2, "correct": True, "state": "checked", "user_answer": "B"},
    ]
    attempt = {**_attempt("listening"), "scoring_policy": "report_only", "grading_details": details}
    db = _PostgrestFakeDB({"mock_item_attempts": [], "web_explanation_objects": []})
    with patch.object(mcs, "supabase_admin", db), \
         patch.object(listening_attempts, "_require_auth", AsyncMock(return_value={"id": USER_ID})), \
         patch.object(listening_attempts, "_fetch_attempt_or_404", return_value=attempt), \
         patch.object(listening_attempts, "bind_owned_attempt", lambda _a: None), \
         patch.object(listening_attempts.blackeye, "attempt_is_blackeye", return_value=False), \
         patch.object(listening_attempts, "_practice_exercise_payloads", return_value=[]), \
         patch.object(listening_attempts, "_source_required_for_test", return_value=False):
        out = asyncio.run(
            listening_attempts.submit_listening_test_attempt(ATTEMPT_ID, authorization="Bearer test")
        )
    assert out["status"] == "submitted" and out["per_question"] == details
    assert db.tables["mock_item_attempts"] == []
