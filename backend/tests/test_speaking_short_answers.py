"""Tests for GET /api/speaking/short-answers (SPK-SHORT-ANSWERS-1)."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from unittest.mock import patch

from fastapi.testclient import TestClient
import pytest

from main import app
from routers import speaking_insights as mod
from services import length_warning as lw

_NOW = datetime(2026, 12, 15, 12, 0, 0, tzinfo=timezone.utc)
_T1 = (_NOW - timedelta(days=1)).isoformat()
_T2 = (_NOW - timedelta(days=5)).isoformat()
_T3 = (_NOW - timedelta(days=10)).isoformat()
_STALE = (_NOW - timedelta(days=30, seconds=1)).isoformat()


class _Resp:
    def __init__(self, data):
        self.data = data


class _FakeTable:
    def __init__(self, name: str, rows: list[dict], *, fail_on: str | None = None):
        self.name = name
        self._rows = list(rows)
        self._fail_on = fail_on
        self.eq_calls: list[tuple[str, object]] = []
        self.in_calls: list[tuple[str, list]] = []

    def select(self, *_cols):
        return self

    def eq(self, field: str, value):
        self.eq_calls.append((field, value))
        self._rows = [r for r in self._rows if str(r.get(field)) == str(value)]
        return self

    def is_(self, field: str, value):
        if value == "null":
            self._rows = [r for r in self._rows if r.get(field) is None]
        return self

    def gte(self, field: str, value):
        self._rows = [r for r in self._rows if (r.get(field) or "") >= value]
        return self

    def in_(self, field: str, vals):
        vals_list = list(vals)
        self.in_calls.append((field, vals_list))
        allowed = set(vals_list)
        self._rows = [r for r in self._rows if r.get(field) in allowed]
        return self

    def order(self, field: str, desc: bool = False):
        self._rows.sort(key=lambda r: r.get(field) or "", reverse=desc)
        return self

    def range(self, start: int, end: int):
        self._rows = self._rows[start:end + 1]
        return self

    def execute(self):
        if self._fail_on == self.name:
            raise RuntimeError(f"boom on {self.name}")
        return _Resp(self._rows)


class _FakeDB:
    def __init__(
        self,
        *,
        marks: list[dict] | None = None,
        sessions: list[dict] | None = None,
        responses: list[dict] | None = None,
        questions: list[dict] | None = None,
        fail_on: str | None = None,
    ):
        self._data = {
            "speaking_progress_marks": list(marks or []),
            "sessions": list(sessions or []),
            "responses": list(responses or []),
            "questions": list(questions or []),
        }
        self._fail_on = fail_on
        self.tables_seen: list[_FakeTable] = []

    def table(self, name: str):
        t = _FakeTable(name, self._data.get(name, []), fail_on=self._fail_on)
        self.tables_seen.append(t)
        return t


def _mark(
    response_id: str | None,
    session_id: str,
    part,
    duration_seconds,
    *,
    user_id: str = "u-1",
    class_assignment_item_id: str | None = None,
    recorded_at: str = _T1,
) -> dict:
    return {
        "response_id": response_id,
        "session_id": session_id,
        "part": part,
        "duration_seconds": duration_seconds,
        "class_assignment_item_id": class_assignment_item_id,
        "user_id": user_id,
        "recorded_at": recorded_at,
    }


def _session(
    session_id: str,
    *,
    sitting_id: str | None = None,
    class_assignment_item_id: str | None = None,
    full_test_attempt_id: str | None = None,
) -> dict:
    return {
        "id": session_id,
        "sitting_id": sitting_id,
        "class_assignment_item_id": class_assignment_item_id,
        "full_test_attempt_id": full_test_attempt_id,
    }


async def _call(db: _FakeDB, user_id: str = "u-1", now: datetime = _NOW):
    from fastapi import Response

    async def _auth(_hdr):
        return {"id": user_id}

    class _FixedDatetime(datetime):
        @classmethod
        def now(cls, tz=None):
            return now if tz is not None else now.replace(tzinfo=None)

    resp = Response()
    with patch.object(mod, "supabase_admin", db), \
         patch.object(mod, "get_supabase_user", side_effect=_auth), \
         patch.object(mod, "datetime", _FixedDatetime):
        out = await mod.get_short_answers(resp, authorization="Bearer test-token")
    return out, resp


@pytest.mark.asyncio
async def test_part_thresholds_boundaries_part2_null_and_zero_excluded():
    marks = [
        _mark("r-p1-in", "s-p1-in", 1, 29.0, recorded_at=_T1),
        _mark("r-p1-eq", "s-p1-eq", 1, 30.0, recorded_at=_T1),
        _mark("r-p3-in", "s-p3-in", 3, 49.0, recorded_at=_T2),
        _mark("r-p3-eq", "s-p3-eq", 3, 50.0, recorded_at=_T2),
        # Part 2 MUST NOT be included even when well below 90/160
        _mark("r-p2", "s-p2", 2, 12.0, recorded_at=_T1),
        # Invalid durations and parts excluded
        _mark("r-zero", "s-zero", 1, 0.0),
        _mark("r-neg", "s-neg", 1, -2.0),
        _mark("r-null", "s-null", 1, None),
        _mark("r-nan", "s-nan", 1, float("nan")),
        _mark("r-bool", "s-bool", 1, True),
        _mark("r-p0", "s-p0", 0, 5.0),
        _mark("r-p4", "s-p4", 4, 5.0),
        _mark("r-stale", "s-stale", 1, 5.0, recorded_at=_STALE),
    ]
    sessions = [_session(m["session_id"]) for m in marks]
    responses = [
        {"id": "r-p1-in", "question_id": "q-1"},
        {"id": "r-p3-in", "question_id": "q-3"},
    ]
    questions = [
        {"id": "q-1", "question_text": "Do you work or study?"},
        {"id": "q-3", "question_text": "Why do people move to cities?"},
    ]

    db = _FakeDB(marks=marks, sessions=sessions, responses=responses, questions=questions)
    out, resp = await _call(db)
    assert resp.headers["cache-control"] == "private, no-store"
    assert [(i.part, i.seconds, i.threshold, i.session_id) for i in out.items] == [
        (1, 29, 30, "s-p1-in"),
        (3, 49, 50, "s-p3-in"),
    ]


@pytest.mark.asyncio
async def test_deduplicates_normalized_question_keeping_latest_and_fills_3_beyond_first_10():
    # First 10 shortest marks share the same question across different question_ids,
    # followed by 2 distinct questions at ranks 11 and 12 (all within top 20).
    marks = []
    sessions = []
    responses = []
    questions = []
    for idx in range(10):
        rid = f"r-dup-{idx}"
        sid = f"s-dup-{idx}"
        qid = f"q-dup-{idx}"
        # Make idx=7 the latest date even though its duration is 17s > 10s
        rec_at = (_NOW - timedelta(days=(1 if idx == 7 else 15 - idx))).isoformat()
        marks.append(_mark(rid, sid, 1, 10.0 + idx, recorded_at=rec_at))
        sessions.append(_session(sid))
        responses.append({"id": rid, "question_id": qid})
        variant = "  Describe   YOUR hometown " if idx % 2 == 0 else "describe your hometown"
        questions.append({"id": qid, "question_text": variant})

    marks.append(_mark("r-q2", "s-q2", 3, 35.0, recorded_at=_T2))
    sessions.append(_session("s-q2"))
    responses.append({"id": "r-q2", "question_id": "q-2"})
    questions.append({"id": "q-2", "question_text": "How has technology changed education?"})

    long_q = "X" * 200
    marks.append(_mark("r-q3", "s-q3", 1, 22.0, recorded_at=_T3))
    sessions.append(_session("s-q3"))
    responses.append({"id": "r-q3", "question_id": "q-3"})
    questions.append({"id": "q-3", "question_text": long_q})

    db = _FakeDB(marks=marks, sessions=sessions, responses=responses, questions=questions)
    out, _ = await _call(db)
    assert len(out.items) == 3
    by_session = {item.session_id: item for item in out.items}
    assert "s-dup-7" in by_session
    assert by_session["s-dup-7"].seconds == 17
    assert "s-q2" in by_session
    assert by_session["s-q3"].question_text == "X" * 160
    # Exactly 1 query on responses and 1 query on questions
    assert sum(1 for t in db.tables_seen if t.name == "responses") == 1
    assert sum(1 for t in db.tables_seen if t.name == "questions") == 1


@pytest.mark.asyncio
async def test_filters_owner_class_and_mock_sittings_but_keeps_full_test_sessions():
    marks = [
        _mark("r-other", "s-other", 1, 5.0, user_id="u-2"),
        _mark("r-asg-m", "s-asg-m", 1, 6.0, class_assignment_item_id="item-1"),
        _mark("r-asg-s", "s-asg-s", 1, 7.0),
        _mark("r-mock", "s-mock", 1, 8.0),
        _mark("r-ft", "s-ft", 3, 20.0, recorded_at=_T1),
    ]
    sessions = [
        _session("s-other"),
        _session("s-asg-m", class_assignment_item_id="item-1"),
        _session("s-asg-s", class_assignment_item_id="item-2"),
        _session("s-mock", sitting_id="sit-1"),
        _session("s-ft", full_test_attempt_id="ft-1"),
    ]
    responses = [{"id": "r-ft", "question_id": "q-ft"}]
    questions = [{"id": "q-ft", "question_text": "What makes a good leader?"}]

    db = _FakeDB(marks=marks, sessions=sessions, responses=responses, questions=questions)
    out, _ = await _call(db, user_id="u-1")
    assert len(out.items) == 1
    assert out.items[0].session_id == "s-ft"
    assert out.items[0].part == 3
    assert out.items[0].question_text == "What makes a good leader?"


@pytest.mark.asyncio
async def test_deleted_questions_return_null_and_do_not_deduplicate_together():
    marks = [
        _mark("r-del-1", "s-del-1", 1, 10.0, recorded_at=_T1),
        _mark("r-del-2", "s-del-2", 3, 18.0, recorded_at=_T2),
        _mark(None, "s-no-rid", 1, 12.0, recorded_at=_T3),
    ]
    sessions = [_session(m["session_id"]) for m in marks]
    responses = [
        {"id": "r-del-1", "question_id": "q-missing"},
        {"id": "r-del-2", "question_id": None},
    ]
    db = _FakeDB(marks=marks, sessions=sessions, responses=responses, questions=[])
    out, _ = await _call(db)
    assert len(out.items) == 3
    assert all(item.question_text is None for item in out.items)
    assert [item.session_id for item in out.items] == ["s-del-1", "s-del-2", "s-no-rid"]


@pytest.mark.asyncio
async def test_thresholds_follow_monkeypatched_length_warning_constant(monkeypatch):
    marks = [
        _mark("r-1", "s-1", 1, 25.0, recorded_at=_T1),
        _mark("r-2", "s-2", 1, 35.0, recorded_at=_T2),
    ]
    sessions = [_session("s-1"), _session("s-2")]
    responses = [{"id": "r-1", "question_id": "q-1"}, {"id": "r-2", "question_id": "q-2"}]
    questions = [{"id": "q-1", "question_text": "Q1"}, {"id": "q-2", "question_text": "Q2"}]

    monkeypatch.setattr(lw, "LENGTH_SOFT_WARNING_THRESHOLDS_SECONDS", {1: 40.0, 2: 90.0, 3: 50.0})
    out_expanded, _ = await _call(
        _FakeDB(marks=marks, sessions=sessions, responses=responses, questions=questions)
    )
    assert [(i.session_id, i.threshold) for i in out_expanded.items] == [
        ("s-1", 40),
        ("s-2", 40),
    ]

    monkeypatch.setattr(lw, "LENGTH_SOFT_WARNING_THRESHOLDS_SECONDS", {1: 20.0, 2: 90.0, 3: 50.0})
    out_narrowed, _ = await _call(
        _FakeDB(marks=marks, sessions=sessions, responses=responses, questions=questions)
    )
    assert out_narrowed.items == []


@pytest.mark.asyncio
@pytest.mark.parametrize("failing_table", ["speaking_progress_marks", "sessions", "responses", "questions"])
async def test_db_failure_raises_503_via_safe_error(failing_table):
    from fastapi import HTTPException

    marks = [_mark("r-1", "s-1", 1, 10.0, recorded_at=_T1)]
    sessions = [_session("s-1")]
    responses = [{"id": "r-1", "question_id": "q-1"}]
    questions = [{"id": "q-1", "question_text": "Q1"}]
    db = _FakeDB(
        marks=marks,
        sessions=sessions,
        responses=responses,
        questions=questions,
        fail_on=failing_table,
    )
    with pytest.raises(HTTPException) as exc_info:
        await _call(db)
    assert exc_info.value.status_code == 503


def test_http_route_auth_openapi_and_response_shape():
    from services.activation_gate import require_active_learner

    schema_paths = app.openapi()["paths"]
    assert "/api/speaking/short-answers" in schema_paths
    assert "get" in schema_paths["/api/speaking/short-answers"]

    client = TestClient(app)
    assert client.get("/api/speaking/short-answers").status_code in (401, 403)

    marks = [_mark("r-1", "s-1", 3, 18.4, recorded_at=_T1)]
    sessions = [_session("s-1")]
    responses = [{"id": "r-1", "question_id": "q-1"}]
    questions = [{"id": "q-1", "question_text": "What do you think?"}]
    db = _FakeDB(marks=marks, sessions=sessions, responses=responses, questions=questions)

    async def _auth(_hdr):
        return {"id": "u-1"}

    async def _active():
        return None

    class _FixedDatetime(datetime):
        @classmethod
        def now(cls, tz=None):
            return _NOW if tz is not None else _NOW.replace(tzinfo=None)

    app.dependency_overrides[require_active_learner] = _active
    try:
        with patch.object(mod, "supabase_admin", db), \
             patch.object(mod, "get_supabase_user", side_effect=_auth), \
             patch.object(mod, "datetime", _FixedDatetime):
            res = client.get(
                "/api/speaking/short-answers",
                headers={"Authorization": "Bearer test-token"},
            )
    finally:
        app.dependency_overrides.pop(require_active_learner, None)

    assert res.status_code == 200
    assert res.headers["cache-control"] == "private, no-store"
    assert res.json() == {
        "window_days": 30,
        "items": [
            {
                "part": 3,
                "seconds": 18,
                "threshold": 50,
                "question_text": "What do you think?",
                "session_id": "s-1",
                "recorded_at": _T1,
            }
        ],
    }
