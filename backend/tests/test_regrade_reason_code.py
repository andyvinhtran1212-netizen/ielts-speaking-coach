"""RESULTSHEET-0065 T21: regrade request reason as code + note (migration 507)."""
from unittest.mock import MagicMock, patch

import pytest
from fastapi.testclient import TestClient

from tests.test_regrade_requests import (
    _ESSAY, _REASON, _REQ, _STUDENT, _clear_overrides, _override_student,
)

_URL = f"/api/writing/essays/{_ESSAY}/regrade-request"


def _post(body, *, insert_data=None):
    db = MagicMock()
    tbl = db.table.return_value
    tbl.select.return_value.eq.return_value.eq.return_value.is_.return_value.limit.return_value.execute.return_value = \
        MagicMock(data=[{"id": _ESSAY, "status": "delivered"}])
    tbl.insert.return_value.execute.return_value = MagicMock(
        data=insert_data or [{"id": _REQ, "status": "pending"}])
    app = _override_student()
    try:
        with patch("routers.writing_student.supabase_admin", db):
            r = TestClient(app).post(_URL, json=body)
    finally:
        _clear_overrides()
    return r, tbl


def test_new_shape_code_only_stores_label_as_reason():
    r, tbl = _post({"reason_code": "score_lower"})
    assert r.status_code == 200
    sent = tbl.insert.call_args[0][0]
    assert sent["reason"] == "Điểm thấp hơn mình nghĩ"
    assert sent["reason_code"] == "score_lower"
    assert sent["note"] is None
    assert sent["student_id"] == _STUDENT["id"]


def test_new_shape_with_note_joins_label_and_note():
    r, tbl = _post({"reason_code": "feedback_mismatch", "note": "  Câu 2 sai  "})
    assert r.status_code == 200
    sent = tbl.insert.call_args[0][0]
    assert sent["reason"] == "Nhận xét không khớp bài: Câu 2 sai"
    assert sent["note"] == "Câu 2 sai"


def test_old_shape_still_works_and_writes_no_new_columns():
    r, tbl = _post({"reason": f"  {_REASON}  "})
    assert r.status_code == 200
    sent = tbl.insert.call_args[0][0]
    assert sent["reason"] == _REASON
    assert "reason_code" not in sent and "note" not in sent


@pytest.mark.parametrize("body", [
    {}, {"reason": _REASON, "reason_code": "score_lower"},
    {"reason": _REASON, "note": "x"},
])
def test_both_or_neither_is_ambiguous_422(body):
    r, tbl = _post(body)
    assert r.status_code == 422
    assert r.json()["detail"]["error_code"] == "regrade_body_ambiguous"
    tbl.insert.assert_not_called()


@pytest.mark.parametrize("body", [
    {"reason_code": "nope"},
    {"note": "ghi chú không có mã"},
    {"reason_code": "other"},
    {"reason_code": "other", "note": "   "},
    {"reason_code": "score_lower", "note": "x" * 301},
    {"reason": "ngắn"},
    {"reason": "x" * 501},
])
def test_invalid_reason_422(body):
    r, tbl = _post(body)
    assert r.status_code == 422
    assert r.json()["detail"]["error_code"] == "regrade_reason_invalid"
    tbl.insert.assert_not_called()


def test_note_of_300_accepted_and_other_with_note_ok():
    assert _post({"reason_code": "other", "note": "x" * 300})[0].status_code == 200


def test_get_selects_new_columns():
    db = MagicMock()
    tbl = db.table.return_value
    tbl.select.return_value.eq.return_value.eq.return_value.limit.return_value.execute.return_value = \
        MagicMock(data=[{"id": _REQ, "reason_code": "other", "note": "n"}])
    app = _override_student()
    try:
        with patch("routers.writing_student.supabase_admin", db):
            r = TestClient(app).get(_URL)
    finally:
        _clear_overrides()
    assert r.status_code == 200
    cols = tbl.select.call_args[0][0]
    assert "reason_code" in cols and "note" in cols


# ── Pre-507 database: the learner flow must keep working ──────────────────

_UNDEFINED = Exception('{"code":"42703","message":"column essay_regrade_requests.reason_code does not exist"}')


def _get_with(db):
    app = _override_student()
    try:
        with patch("routers.writing_student.supabase_admin", db):
            return TestClient(app).get(_URL)
    finally:
        _clear_overrides()


def _get_chain(execute_side_effect):
    db = MagicMock()
    tbl = db.table.return_value
    tbl.select.return_value.eq.return_value.eq.return_value.limit.return_value.execute.side_effect = execute_side_effect
    return db, tbl


def test_get_pre_507_no_request_returns_null_not_500():
    db, tbl = _get_chain([_UNDEFINED, MagicMock(data=[])])
    r = _get_with(db)
    assert r.status_code == 200 and r.json() == {"request": None}
    first, second = (c[0][0] for c in tbl.select.call_args_list)
    assert "reason_code" in first and "reason_code" not in second and "note" not in second


def test_get_pre_507_existing_request_gets_null_optional_fields():
    legacy = {"id": _REQ, "status": "pending", "reason": _REASON, "admin_response": None, "created_at": "t"}
    db, _ = _get_chain([_UNDEFINED, MagicMock(data=[dict(legacy)])])
    body = _get_with(db).json()["request"]
    assert body["reason"] == _REASON and body["reason_code"] is None and body["note"] is None


def test_get_other_errors_are_not_swallowed():
    db, _ = _get_chain([RuntimeError("connection reset")])
    app = _override_student()
    try:
        with patch("routers.writing_student.supabase_admin", db):
            r = TestClient(app, raise_server_exceptions=False).get(_URL)
    finally:
        _clear_overrides()
    assert r.status_code == 500


def test_post_coded_before_507_is_503_with_code_and_old_shape_still_ok():
    db = MagicMock()
    tbl = db.table.return_value
    tbl.select.return_value.eq.return_value.eq.return_value.is_.return_value.limit.return_value.execute.return_value = \
        MagicMock(data=[{"id": _ESSAY, "status": "delivered"}])
    tbl.insert.return_value.execute.side_effect = _UNDEFINED
    app = _override_student()
    try:
        with patch("routers.writing_student.supabase_admin", db):
            r = TestClient(app).post(_URL, json={"reason_code": "score_lower"})
    finally:
        _clear_overrides()
    assert r.status_code == 503
    assert r.json()["detail"]["error_code"] == "regrade_reason_code_unavailable"
    # Old shape on a pre-507 schema: payload carries no new columns, so it succeeds.
    ok, tbl2 = _post({"reason": _REASON})
    assert ok.status_code == 200 and "reason_code" not in tbl2.insert.call_args[0][0]


def test_learner_flow_pre_and_post_507_get_post_get():
    # Pre-507: GET null -> legacy POST -> GET shows the request without new fields.
    legacy = {"id": _REQ, "status": "pending", "reason": _REASON, "admin_response": None, "created_at": "t"}
    db, _ = _get_chain([_UNDEFINED, MagicMock(data=[]), _UNDEFINED, MagicMock(data=[dict(legacy)])])
    assert _get_with(db).json() == {"request": None}
    assert _get_with(db).json()["request"]["note"] is None
    # Migrated: GET reads the new columns in one query.
    row = {**legacy, "reason_code": "other", "note": "n"}
    db2, tbl2 = _get_chain([MagicMock(data=[row])])
    assert _get_with(db2).json()["request"]["reason_code"] == "other"
    assert tbl2.select.call_count == 1
