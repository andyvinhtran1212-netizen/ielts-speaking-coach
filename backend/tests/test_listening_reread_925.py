"""Mục 925 · D-1198 — đọc lại lượt Listening dùng chung cách trả với lúc nộp."""

from __future__ import annotations

import asyncio
import json
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
import uuid

import pytest
from fastapi import HTTPException

from routers.listening import _common as l_common
from routers.listening import attempts as l_attempts
from routers.listening import student_fulltest as l_list
from services import library_attempt_visibility as vis
from services import mock_correction_service as mcs


ALLOWED_WITHHELD_KEYS = frozenset({
    "attempt_id",
    "test_id",
    "status",
    "scoring_policy",
    "started_at",
    "submitted_at",
    "answers",
    "post_test_capture_required",
    "question_states",
    "result_withheld",
})

POLICY_TABLES = frozenset({
    "web_explanation_objects",
    "mock_exam_sittings",
    "mock_exams",
    "class_assignment_items",
    "class_assignments",
    "listening_tests",
    "reading_tests",
    "mock_post_test_captures",
})

USER_ID = "00000000-0000-0000-0000-000000000925"
TEST_ID = "11111111-1111-1111-1111-111111110925"
SITTING_ID = "22222222-2222-2222-2222-222222220925"
EXAM_ID = "33333333-3333-3333-3333-333333330925"
CLASS_ITEM_ID = "44444444-4444-4444-4444-444444440925"
ASSIGN_ID = "55555555-5555-5555-5555-555555550925"
STUDENT_ID = "66666666-6666-6666-6666-666666660925"


class _FakeQuery:
    def __init__(self, db: "_FakeDB", table: str):
        self._db = db
        self._table = table
        self._op = "select"
        self._payload = None
        self._eq: list[tuple[str, object]] = []
        self._in: list[tuple[str, set]] = []
        self._is_null: list[str] = []
        self._gt: list[tuple[str, object]] = []
        self._orders: list[tuple[str, bool]] = []
        self._limit: int | None = None
        self._range: tuple[int, int] | None = None
        self._count: str | None = None

    def select(self, *_cols, count=None, **_kw):
        self._op = "select"
        self._count = count
        return self

    def insert(self, payload):
        self._op = "insert"
        self._payload = payload
        return self

    def update(self, payload):
        self._op = "update"
        self._payload = payload
        return self

    def upsert(self, payload, **_kw):
        self._op = "upsert"
        self._payload = payload
        return self

    def eq(self, col: str, val: object):
        self._eq.append((col, val))
        return self

    def in_(self, col: str, vals):
        self._in.append((col, set(vals)))
        return self

    def is_(self, col: str, val: str):
        if str(val).lower() == "null":
            self._is_null.append(col)
        return self

    def gt(self, col: str, val: object):
        self._gt.append((col, val))
        return self

    def not_(self):
        return self

    def or_(self, *_a, **_k):
        return self

    def order(self, col: str, desc: bool = False):
        self._orders.append((col, bool(desc)))
        return self

    def limit(self, n: int):
        self._limit = int(n)
        return self

    def range(self, start: int, end: int):
        self._range = (int(start), int(end))
        return self

    def _matches(self, row: dict) -> bool:
        for col, val in self._eq:
            actual = row.get(col)
            if col == "answers" and isinstance(val, str):
                try:
                    if actual != json.loads(val) and actual != val:
                        return False
                except ValueError:
                    if actual != val:
                        return False
            elif actual != val:
                return False
        for col, vals in self._in:
            if row.get(col) not in vals:
                return False
        for col in self._is_null:
            if row.get(col) is not None:
                return False
        for col, val in self._gt:
            actual = row.get(col)
            if actual is None or str(actual) <= str(val):
                return False
        return True

    def execute(self):
        self._db.queries.append((self._table, self._op))
        if self._table in self._db.fail_tables:
            raise RuntimeError(f"simulated failure on {self._table}")
        rows = self._db.tables.setdefault(self._table, [])
        if self._op == "insert":
            batch = self._payload if isinstance(self._payload, list) else [self._payload]
            inserted = [dict(r) for r in batch]
            rows.extend(inserted)
            return SimpleNamespace(data=inserted, count=len(inserted))
        if self._op == "upsert":
            batch = self._payload if isinstance(self._payload, list) else [self._payload]
            out = [dict(r) for r in batch]
            rows.extend(out)
            return SimpleNamespace(data=out, count=len(out))
        if self._op == "update":
            updated = []
            for row in rows:
                if self._matches(row):
                    row.update(self._payload)
                    updated.append(dict(row))
            return SimpleNamespace(data=updated, count=len(updated))
        matched = [dict(r) for r in rows if self._matches(r)]
        total = len(matched) if self._count == "exact" else None
        for col, desc in reversed(self._orders):
            matched.sort(key=lambda r, c=col: str(r.get(c) or ""), reverse=desc)
        if self._range is not None:
            start, end = self._range
            matched = matched[start : end + 1]
        if self._limit is not None:
            matched = matched[: self._limit]
        return SimpleNamespace(data=matched, count=total)


class _FakeDB:
    def __init__(self, tables: dict[str, list[dict]], *, fail_tables=()):
        self.tables = tables
        self.fail_tables = set(fail_tables)
        self.queries: list[tuple[str, str]] = []

    def table(self, name: str):
        return _FakeQuery(self, name)


def _now(offset_hours: int = 0) -> str:
    return (datetime.now(timezone.utc) + timedelta(hours=offset_hours)).isoformat()


def _grading() -> list[dict]:
    return [
        {"q_num": 1, "correct": True, "user_answer": "alpha", "expected": "alpha", "section_num": 1},
        {"q_num": 2, "correct": False, "user_answer": "", "expected": "beta", "section_num": 1},
    ]


def _exercise_row(test_id: str = TEST_ID) -> dict:
    return {
        "id": "ex-1",
        "content_id": "sec-1",
        "test_id": test_id,
        "section_num": 1,
        "exercise_order": 1,
        "payload": {
            "template_kind": "short_answer",
            "questions": [
                {"q_num": 1, "prompt": "Q1"},
                {"q_num": 2, "prompt": "Q2"},
            ],
            "answers": [
                {"q_num": 1, "answer": "alpha"},
                {"q_num": 2, "answer": "beta"},
            ],
            "solutions": {
                "1": {"why": "Because alpha"},
                "2": {"why": "Because beta"},
            },
        },
    }


def _explanation_rows(
    skill: str = "listening",
    test_id: str = TEST_ID,
    *,
    version: str = "v1",
) -> list[dict]:
    fk = "listening_test_id" if skill == "listening" else "reading_test_id"
    return [
        {
            "id": f"exp-{q}",
            "object_id": f"obj-{q}",
            fk: test_id,
            "question_number": q,
            "is_current": True,
            "content_version": version,
            "rights_status": "cleared",
            "editorial_status": "approved",
            "serving_status": "published",
            "payload": {"why": f"explanation {q}"},
        }
        for q in (1, 2)
    ]


def _attempt_row(
    attempt_id: str | None = None,
    *,
    test_id: str = TEST_ID,
    status: str = "submitted",
    scoring_policy: str = "diagnostic",
    sitting_id: str | None = None,
    class_assignment_item_id: str | None = None,
    answers: list[dict] | None = None,
    grading_details: list[dict] | None = None,
) -> dict:
    aid = attempt_id or str(uuid.uuid4())
    return {
        "id": aid,
        "test_id": test_id,
        "user_id": USER_ID,
        "status": status,
        "scoring_policy": scoring_policy,
        "sitting_id": sitting_id,
        "class_assignment_item_id": class_assignment_item_id,
        "attempt_purpose": "mock_delivery" if sitting_id else "practice",
        "score": 1 if status == "submitted" else None,
        "band_estimate": 5.0 if status == "submitted" else None,
        "answers": answers if answers is not None else [
            {"q_num": 1, "user_answer": "alpha"},
            {"q_num": 2, "user_answer": ""},
        ],
        "grading_details": grading_details if grading_details is not None else (
            _grading() if status == "submitted" else []
        ),
        "trap_analytics": {"total": 2} if status == "submitted" else {},
        "result_summary": {"summary": "done"} if status == "submitted" else {},
        "started_at": _now(-1),
        "submitted_at": _now(0) if status == "submitted" else None,
        "created_at": _now(-1),
        "resume_expires_at": _now(24),
        "renderer_affinity": "next",
        "write_guard_at": None,
    }


def _test_row(
    test_type: str = "full",
    *,
    test_id: str = TEST_ID,
    mode: str = "immediate_after_capture",
    public_practice_enabled: bool = True,
    version: str = "v1",
) -> dict:
    return {
        "id": test_id,
        "title": f"Test {test_type}",
        "test_type": test_type,
        "status": "published",
        "full_audio_storage_path": "audio/test.mp3",
        "audio_url": "https://fixture.test/a.mp3",
        "audio_storage_path": None,
        "section_offsets": {},
        "band_table": {},
        "time_limit_minutes": 30,
        "public_practice_enabled": public_practice_enabled,
        "web_explanation_mode": mode,
        "web_explanations_released_at": None,
        "web_explanation_content_version": version,
        "created_at": _now(-24),
        "deleted_at": None,
    }


def _patch_db(monkeypatch: pytest.MonkeyPatch, db: _FakeDB) -> None:
    monkeypatch.setattr(l_common, "supabase_admin", db)
    monkeypatch.setattr(l_attempts, "supabase_admin", db)
    monkeypatch.setattr(l_list, "supabase_admin", db)
    monkeypatch.setattr(mcs, "supabase_admin", db)
    monkeypatch.setattr("services.mock_exam_service.supabase_admin", db)
    monkeypatch.setattr(
        l_attempts, "note_persisted_exam_result", lambda *_a, **_k: None
    )
    monkeypatch.setattr(
        l_attempts.blackeye, "attempt_is_blackeye", lambda *_a, **_k: False
    )
    monkeypatch.setattr(
        l_attempts.blackeye, "test_identity", lambda *_a, **_k: {}
    )

    async def _auth(_hdr):
        return {"id": USER_ID, "email": "learner@example.test"}

    async def _not_admin(_hdr):
        return False

    monkeypatch.setattr(l_attempts, "_require_auth", _auth)
    monkeypatch.setattr(l_attempts, "_is_admin", _not_admin)
    monkeypatch.setattr(l_list, "_require_auth", _auth)

    async def _allow_cambridge(*_a, **_k):
        return None

    if hasattr(l_list, "_check_cambridge_cohort_access"):
        monkeypatch.setattr(l_list, "_check_cambridge_cohort_access", _allow_cambridge)

    monkeypatch.setattr(
        "services.mock_paper_policy.load_marking_snapshot",
        lambda *_a, **_k: None,
    )
    monkeypatch.setattr(
        "services.mock_paper_policy.guard_owned_attempt",
        lambda *_a, **_k: None,
    )
    monkeypatch.setattr(
        "services.mock_paper_policy.attempt_receipt",
        lambda *_a, **_k: {},
    )
    monkeypatch.setattr(
        "services.mock_attempt_flags.review_flag_state",
        lambda *_a, **_k: {"review_flags": []},
    )


def _json_body(resp) -> dict:
    if isinstance(resp, dict):
        return resp
    assert resp.headers.get("cache-control") == "private, no-store"
    return json.loads(resp.body.decode("utf-8"))


def _base_tables(
    *,
    test_type: str = "full",
    mode: str = "immediate_after_capture",
    with_explanations: bool = True,
    with_capture: bool = False,
    attempt: dict | None = None,
    sitting: dict | None = None,
    exam: dict | None = None,
    assignment: dict | None = None,
    class_item: dict | None = None,
) -> dict[str, list[dict]]:
    att = attempt or _attempt_row()
    cat_row = {
        **_test_row(test_type, mode=mode),
        "is_public": True,
        "scoring_policy": "diagnostic",
        "full_audio_storage_path": "audio/test.mp3",
        "question_count": 2,
    }
    tables: dict[str, list[dict]] = {
        "listening_tests": [_test_row(test_type, mode=mode)],
        "listening_public_practice_catalog": [cat_row],
        "listening_content": [{"id": "sec-1", "test_id": TEST_ID, "section_num": 1, "transcript": ""}],
        "listening_exercises": [_exercise_row()],
        "listening_test_attempts": [att],
        "web_explanation_objects": _explanation_rows("listening") if with_explanations else [],
        "mock_post_test_captures": (
            [{"listening_attempt_id": att["id"], "learner_id": USER_ID}] if with_capture else []
        ),
        "mock_exam_sittings": [sitting] if sitting else [],
        "mock_exams": [exam] if exam else [],
        "class_assignments": [assignment] if assignment else [],
        "class_assignment_items": [class_item] if class_item else [],
        "students": [{"id": STUDENT_ID, "user_id": USER_ID}],
        "mock_item_attempts": [],
        "listening_attempt_item_events": [],
    }
    return tables


@pytest.mark.parametrize("test_type", ["full", "mini"])
def test_reread_full_and_mini_withheld_then_open(monkeypatch, test_type):
    """đọc lại lượt Listening dùng chung cách trả với lúc nộp."""
    att = _attempt_row()
    db = _FakeDB(_base_tables(test_type=test_type, attempt=att))
    _patch_db(monkeypatch, db)

    resp = asyncio.run(
        l_attempts.get_listening_test_attempt(uuid.UUID(att["id"]), authorization="Bearer tok")
    )
    assert resp.status_code == 200
    body = _json_body(resp)
    assert set(body.keys()) == ALLOWED_WITHHELD_KEYS
    assert body["attempt_id"] == att["id"]
    assert body["test_id"] == TEST_ID
    assert body["status"] == "submitted"
    assert body["scoring_policy"] == "diagnostic"
    assert body["post_test_capture_required"] is True
    assert body["result_withheld"] is True
    assert body["question_states"] == [
        {"question_number": 1, "blank": False},
        {"question_number": 2, "blank": True},
    ]

    db.tables["mock_post_test_captures"].append(
        {"listening_attempt_id": att["id"], "learner_id": USER_ID}
    )
    resp_after = asyncio.run(
        l_attempts.get_listening_test_attempt(uuid.UUID(att["id"]), authorization="Bearer tok")
    )
    assert resp_after.status_code == 200
    body_after = _json_body(resp_after)
    assert body_after["score"] == 1
    assert body_after["max_score"] == 2
    assert "grading_details" in body_after
    assert "result_withheld" not in body_after


def test_reread_unchanged_paths_and_no_extra_query_while_in_progress(monkeypatch):
    # in_progress: 0 policy queries
    in_prog = _attempt_row(status="in_progress")
    db_ip = _FakeDB(_base_tables(test_type="full", attempt=in_prog))
    _patch_db(monkeypatch, db_ip)
    resp_ip = asyncio.run(
        l_attempts.get_listening_test_attempt(uuid.UUID(in_prog["id"]), authorization="Bearer tok")
    )
    assert resp_ip.status_code == 200
    assert _json_body(resp_ip)["status"] == "in_progress"
    assert not {t for t, _ in db_ip.queries} & POLICY_TABLES

    # report_only: unchanged, 0 policy queries
    rep = _attempt_row(scoring_policy="report_only")
    db_rep = _FakeDB(_base_tables(test_type="full", attempt=rep))
    _patch_db(monkeypatch, db_rep)
    resp_rep = asyncio.run(
        l_attempts.get_listening_test_attempt(uuid.UUID(rep["id"]), authorization="Bearer tok")
    )
    assert resp_rep.status_code == 200
    assert _json_body(resp_rep)["scoring_policy"] == "report_only"
    assert not {t for t, _ in db_rep.queries} & POLICY_TABLES

    # No explanation rows -> full
    att_no_exp = _attempt_row()
    db_no_exp = _FakeDB(_base_tables(test_type="full", attempt=att_no_exp, with_explanations=False))
    _patch_db(monkeypatch, db_no_exp)
    body_no_exp = _json_body(asyncio.run(
        l_attempts.get_listening_test_attempt(uuid.UUID(att_no_exp["id"]), authorization="Bearer tok")
    ))
    assert body_no_exp["score"] == 1
    assert "result_withheld" not in body_no_exp

    # Policy disabled -> full
    att_dis = _attempt_row()
    db_dis = _FakeDB(_base_tables(test_type="full", mode="disabled", attempt=att_dis))
    _patch_db(monkeypatch, db_dis)
    body_dis = _json_body(asyncio.run(
        l_attempts.get_listening_test_attempt(uuid.UUID(att_dis["id"]), authorization="Bearer tok")
    ))
    assert body_dis["score"] == 1
    assert "result_withheld" not in body_dis

    # Black Eye -> delegates unchanged
    att_be = _attempt_row()
    db_be = _FakeDB(_base_tables(test_type="full", attempt=att_be))
    _patch_db(monkeypatch, db_be)
    monkeypatch.setattr(l_attempts.blackeye, "attempt_is_blackeye", lambda *_a, **_k: True)
    monkeypatch.setattr(l_attempts.blackeye, "state", lambda *_a, **_k: {"kind": "blackeye", "id": att_be["id"]})
    body_be = _json_body(asyncio.run(
        l_attempts.get_listening_test_attempt(uuid.UUID(att_be["id"]), authorization="Bearer tok")
    ))
    assert body_be == {"kind": "blackeye", "id": att_be["id"]}

    # Sealed mock -> 403
    att_sealed = _attempt_row(sitting_id=SITTING_ID)
    sitting_sealed = {"id": SITTING_ID, "mock_exam_id": EXAM_ID, "status": "submitted", "sealed": True}
    exam_on = {
        "id": EXAM_ID,
        "web_explanation_mode": "immediate_after_capture",
        "web_explanations_released_at": None,
        "web_explanation_content_version": "v1",
        "post_test_capture_required": True,
    }
    db_sealed = _FakeDB(_base_tables(test_type="full", attempt=att_sealed, sitting=sitting_sealed, exam=exam_on))
    _patch_db(monkeypatch, db_sealed)
    with pytest.raises(HTTPException) as exc:
        asyncio.run(l_attempts.get_listening_test_attempt(uuid.UUID(att_sealed["id"]), authorization="Bearer tok"))
    assert exc.value.status_code == 403

    # Released mock without capture -> 200 withheld exact keys
    sitting_rel = {"id": SITTING_ID, "mock_exam_id": EXAM_ID, "status": "released", "sealed": False}
    db_rel = _FakeDB(_base_tables(test_type="full", attempt=att_sealed, sitting=sitting_rel, exam=exam_on))
    _patch_db(monkeypatch, db_rel)
    resp_rel = asyncio.run(
        l_attempts.get_listening_test_attempt(uuid.UUID(att_sealed["id"]), authorization="Bearer tok")
    )
    assert resp_rel.status_code == 200
    body_rel = _json_body(resp_rel)
    assert set(body_rel.keys()) == ALLOWED_WITHHELD_KEYS
    assert body_rel["result_withheld"] is True


def test_practice_standalone_immediate_and_admin_release(monkeypatch):
    att = _attempt_row(status="in_progress")
    db = _FakeDB(_base_tables(test_type="practice", mode="immediate_after_capture", attempt=att))
    _patch_db(monkeypatch, db)
    monkeypatch.setattr(mcs, "record_answer_commit", lambda *_a, **_k: None)

    submit_body = asyncio.run(
        l_attempts.submit_listening_test_attempt(uuid.UUID(att["id"]), body=None, authorization="Bearer tok")
    )
    assert submit_body["score"] == 1
    assert submit_body["max_score"] == 2
    assert "per_question" in submit_body
    assert "result_withheld" not in submit_body

    reread_body = _json_body(asyncio.run(
        l_attempts.get_listening_test_attempt(uuid.UUID(att["id"]), authorization="Bearer tok")
    ))
    assert reread_body["score"] == 1
    assert "grading_details" in reread_body
    assert "result_withheld" not in reread_body

    review_body = asyncio.run(
        l_attempts.get_listening_test_attempt_review(uuid.UUID(att["id"]), authorization="Bearer tok")
    )
    assert review_body["score"] == 1

    listed = asyncio.run(l_list.list_published_listening_tests(
        test_type="practice", programme_id=None, practice_group=None, limit=20, offset=0, authorization="Bearer tok"
    ))
    assert listed["items"][0]["user_best_score"] == 1

    # admin_release still waits for release on explanations
    db.tables["listening_tests"][0]["web_explanation_mode"] = "admin_release"
    submitted = db.tables["listening_test_attempts"][0]
    access = mcs.explanation_access("listening", submitted)
    assert access is not None
    assert access["allowed"] is False


def test_practice_class_assignment_keeps_capture_required(monkeypatch):
    assignment = {
        "id": ASSIGN_ID,
        "content_config": {
            "correction_policy": {
                "web_explanation_mode": "immediate_after_capture",
                "post_test_capture_required": True,
            }
        },
    }
    class_item = {"id": CLASS_ITEM_ID, "assignment_id": ASSIGN_ID}
    att = _attempt_row(class_assignment_item_id=CLASS_ITEM_ID)
    db = _FakeDB(_base_tables(test_type="practice", attempt=att, assignment=assignment, class_item=class_item))
    _patch_db(monkeypatch, db)

    policy = mcs._effective_policy("listening", att)
    assert policy["scope"] == "class_assignment"
    assert policy["capture_required"] is True

    body = _json_body(asyncio.run(
        l_attempts.get_listening_test_attempt(uuid.UUID(att["id"]), authorization="Bearer tok")
    ))
    assert set(body.keys()) == ALLOWED_WITHHELD_KEYS
    assert body["result_withheld"] is True

    with pytest.raises(HTTPException) as exc:
        asyncio.run(l_attempts.get_listening_test_attempt_review(uuid.UUID(att["id"]), authorization="Bearer tok"))
    assert exc.value.status_code == 409

    listed = asyncio.run(l_list.list_published_listening_tests(
        test_type="practice", programme_id=None, practice_group=None, limit=20, offset=0, authorization="Bearer tok"
    ))
    assert listed["items"][0].get("user_best_score") is None


def test_practice_library_separates_from_open_class_attempt_and_never_closes_a_mock_attempt(monkeypatch):
    class_att = _attempt_row(status="in_progress", class_assignment_item_id=CLASS_ITEM_ID)
    mock_att = _attempt_row(status="in_progress", sitting_id=SITTING_ID)
    sitting = {"id": SITTING_ID, "mock_exam_id": EXAM_ID, "status": "in_progress", "sealed": True}
    db = _FakeDB(_base_tables(test_type="practice", attempt=class_att, sitting=sitting))
    db.tables["listening_test_attempts"].append(mock_att)
    _patch_db(monkeypatch, db)

    def _allow_start(*_a, **_k):
        return {
            "attempt_purpose": "practice",
            "paper_revision": None,
            "policy_revision": None,
            "mock_sitting_id": None,
            "class_assignment_item_id": None,
        }

    monkeypatch.setattr(l_attempts, "_assert_listening_exam_content_allowed", _allow_start)
    monkeypatch.setattr(
        l_attempts.cambridge_access_gate, "require_active_cohort_for_cambridge", lambda *_a, **_k: None
    )
    monkeypatch.setattr(l_attempts, "_open_guarded_attempts", lambda *_a, **_k: (True, False))

    # Library in-progress skips open class attempt
    res_lib = asyncio.run(
        l_attempts.get_in_progress_listening_attempt(uuid.UUID(TEST_ID), authorization="Bearer tok")
    )
    assert res_lib["attempt"] is None

    # Class item still resumes its own attempt
    res_cls = asyncio.run(
        l_attempts.get_in_progress_listening_attempt(
            uuid.UUID(TEST_ID), class_item=CLASS_ITEM_ID, authorization="Bearer tok"
        )
    )
    assert res_cls["attempt"]["attempt_id"] == class_att["id"]

    # Starting practice from library creates standalone attempt and leaves class attempt untouched
    started = asyncio.run(
        l_attempts.start_listening_test_attempt(uuid.UUID(TEST_ID), authorization="Bearer tok")
    )
    assert started["attempt_id"] != class_att["id"]
    rows_by_id = {r["id"]: r for r in db.tables["listening_test_attempts"]}
    assert rows_by_id[class_att["id"]]["status"] == "in_progress"
    assert rows_by_id[started["attempt_id"]].get("class_assignment_item_id") is None

    # D-1245 (item 966): a practice start never closes the attempt of a mock exam, even
    # when the body names the sitting. (The database answers mock_delivery or refuses
    # such a request, so a real one is admitted before the start-over scope.)
    req_with_sitting = l_attempts._ListeningAttemptStartRequest(mock_sitting_id=SITTING_ID)
    started_with_sitting = asyncio.run(
        l_attempts.start_listening_test_attempt(
            uuid.UUID(TEST_ID), body=req_with_sitting, authorization="Bearer tok"
        )
    )
    rows_by_id = {r["id"]: r for r in db.tables["listening_test_attempts"]}
    assert started_with_sitting["attempt_id"] != mock_att["id"]
    assert rows_by_id[mock_att["id"]]["status"] == "in_progress"


def test_reread_policy_failure_returns_200_withheld(monkeypatch):
    att = _attempt_row()
    db = _FakeDB(_base_tables(test_type="full", attempt=att), fail_tables={"listening_tests"})
    _patch_db(monkeypatch, db)

    resp = asyncio.run(
        l_attempts.get_listening_test_attempt(uuid.UUID(att["id"]), authorization="Bearer tok")
    )
    assert resp.status_code == 200
    body = _json_body(resp)
    assert set(body.keys()) == ALLOWED_WITHHELD_KEYS
    assert body["status"] == "submitted"
    assert body["post_test_capture_required"] is True
    assert body["result_withheld"] is True


@pytest.mark.parametrize(
    "case_name,test_type,sitting_id,class_item_id,exam_flag,class_flag",
    [
        ("full_standalone", "full", None, None, None, None),
        ("mini_standalone", "mini", None, None, None, None),
        ("practice_standalone", "practice", None, None, None, None),
        ("practice_class_on", "practice", None, CLASS_ITEM_ID, None, True),
        ("practice_class_off", "practice", None, CLASS_ITEM_ID, None, False),
        ("practice_released_mock_on", "practice", SITTING_ID, None, True, None),
        ("practice_released_mock_off", "practice", SITTING_ID, None, False, None),
    ],
)
def test_effective_policy_and_library_visibility_parity(
    monkeypatch, case_name, test_type, sitting_id, class_item_id, exam_flag, class_flag
):
    att = _attempt_row(sitting_id=sitting_id, class_assignment_item_id=class_item_id)
    sitting = (
        {"id": SITTING_ID, "mock_exam_id": EXAM_ID, "status": "released", "sealed": False}
        if sitting_id else None
    )
    exam = (
        {
            "id": EXAM_ID,
            "web_explanation_mode": "immediate_after_capture",
            "web_explanations_released_at": None,
            "web_explanation_content_version": "v1",
            "post_test_capture_required": bool(exam_flag),
        }
        if sitting_id else None
    )
    assignment = (
        {
            "id": ASSIGN_ID,
            "content_config": {
                "correction_policy": {
                    "web_explanation_mode": "immediate_after_capture",
                    "post_test_capture_required": bool(class_flag),
                }
            },
        }
        if class_item_id else None
    )
    class_item = {"id": CLASS_ITEM_ID, "assignment_id": ASSIGN_ID} if class_item_id else None

    db = _FakeDB(_base_tables(
        test_type=test_type,
        attempt=att,
        sitting=sitting,
        exam=exam,
        assignment=assignment,
        class_item=class_item,
    ))
    _patch_db(monkeypatch, db)

    policy = mcs._effective_policy("listening", att)
    single_requires = bool(policy.get("capture_required")) and (policy.get("mode") or "disabled") != "disabled"
    reviewable = vis.select_reviewable_attempt_ids(
        {TEST_ID: [((1.0, 1.0, 1), att)]},
        skill="listening",
        db=db,
        sittings_by_id={SITTING_ID: sitting} if sitting else None,
    )
    batch_requires = att["id"] not in reviewable
    assert single_requires == batch_requires, case_name


@pytest.mark.parametrize(
    "test_type,class_item_id,expect_withheld",
    [
        ("full", None, True),
        ("mini", None, True),
        ("practice", None, False),
        ("practice", CLASS_ITEM_ID, True),
    ],
)
def test_cross_surface_parity(monkeypatch, test_type, class_item_id, expect_withheld):
    att = _attempt_row(status="in_progress", class_assignment_item_id=class_item_id)
    assignment = (
        {
            "id": ASSIGN_ID,
            "content_config": {
                "correction_policy": {
                    "web_explanation_mode": "immediate_after_capture",
                    "post_test_capture_required": True,
                }
            },
        }
        if class_item_id else None
    )
    class_item = {"id": CLASS_ITEM_ID, "assignment_id": ASSIGN_ID} if class_item_id else None
    db = _FakeDB(_base_tables(test_type=test_type, attempt=att, assignment=assignment, class_item=class_item))
    _patch_db(monkeypatch, db)
    monkeypatch.setattr(mcs, "record_answer_commit", lambda *_a, **_k: None)

    submit_body = asyncio.run(
        l_attempts.submit_listening_test_attempt(uuid.UUID(att["id"]), body=None, authorization="Bearer tok")
    )
    reread_body = _json_body(asyncio.run(
        l_attempts.get_listening_test_attempt(uuid.UUID(att["id"]), authorization="Bearer tok")
    ))
    listed = asyncio.run(l_list.list_published_listening_tests(
        test_type=test_type, programme_id=None, practice_group=None, limit=20, offset=0, authorization="Bearer tok"
    ))
    list_has_score = listed["items"][0].get("user_best_score") is not None

    if expect_withheld:
        assert submit_body.get("result_withheld") is True
        assert set(reread_body.keys()) == ALLOWED_WITHHELD_KEYS
        assert reread_body["result_withheld"] is True
        assert list_has_score is False
        with pytest.raises(HTTPException) as exc:
            asyncio.run(l_attempts.get_listening_test_attempt_review(uuid.UUID(att["id"]), authorization="Bearer tok"))
        assert exc.value.status_code == 409
    else:
        assert "result_withheld" not in submit_body
        assert "result_withheld" not in reread_body
        assert list_has_score is True
        review_body = asyncio.run(
            l_attempts.get_listening_test_attempt_review(uuid.UUID(att["id"]), authorization="Bearer tok")
        )
        assert review_body["score"] == 1


def test_reading_same_test_id_unchanged(monkeypatch):
    att = _attempt_row()
    reading_test = _test_row("practice", mode="immediate_after_capture")
    tables = {
        "reading_tests": [reading_test],
        "web_explanation_objects": _explanation_rows("reading"),
        "mock_post_test_captures": [],
    }
    db = _FakeDB(tables)
    _patch_db(monkeypatch, db)

    policy = mcs._effective_policy("reading", att)
    assert policy["capture_required"] is True
    reviewable = vis.select_reviewable_attempt_ids(
        {TEST_ID: [((1.0, 1.0, 1), att)]},
        skill="reading",
        db=db,
    )
    assert att["id"] not in reviewable
