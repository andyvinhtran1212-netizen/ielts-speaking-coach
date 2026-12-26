"""Tests for GET /api/speaking/short-answers (SPK-SHORT-ANSWERS-1)."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from unittest.mock import patch

from fastapi.testclient import TestClient
import pytest

from main import app
from routers import speaking_insights as mod
from services import length_warning as lw
from services.retention import DEFAULT_WINDOW, OPEN_WINDOW, ContentWindow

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
        self.is_calls: list[tuple[str, object]] = []
        self.or_calls: list[str] = []
        self.order_calls: list[tuple[str, bool]] = []
        self._range: tuple[int, int] | None = None
        self._limit: int | None = None
        self.select_cols: tuple[str, ...] = ()

    def select(self, *cols):
        self.select_cols = cols
        return self

    def eq(self, field: str, value):
        self.eq_calls.append((field, value))
        self._rows = [r for r in self._rows if str(r.get(field)) == str(value)]
        return self

    def is_(self, field: str, value):
        self.is_calls.append((field, value))
        if value == "null":
            self._rows = [r for r in self._rows if r.get(field) is None]
        return self

    def or_(self, expr: str):
        self.or_calls.append(expr)

        def _split_top_level(text: str) -> list[str]:
            parts: list[str] = []
            depth = 0
            start = 0
            for idx, ch in enumerate(text):
                if ch == "(":
                    depth += 1
                elif ch == ")":
                    depth -= 1
                elif ch == "," and depth == 0:
                    parts.append(text[start:idx].strip())
                    start = idx + 1
            tail = text[start:].strip()
            if tail:
                parts.append(tail)
            return parts

        def _eval_atom(row: dict, atom: str) -> bool:
            if atom.startswith("and(") and atom.endswith(")"):
                return all(_eval_atom(row, sub) for sub in _split_top_level(atom[4:-1]))
            parts = atom.split(".", 2)
            if len(parts) != 3:
                return False
            field, op, bound = parts
            raw_val = row.get(field)
            if not isinstance(raw_val, str):
                return False
            if op == "gte":
                return raw_val >= bound
            if op == "lt":
                return raw_val < bound
            if op == "eq":
                return raw_val == bound
            return False

        clauses = _split_top_level(expr)
        self._rows = [r for r in self._rows if any(_eval_atom(r, c) for c in clauses)]
        return self

    def gte(self, field: str, value):
        self._rows = [r for r in self._rows if (r.get(field) or "") >= value]
        return self

    def gt(self, field: str, value):
        def _ok(raw):
            return (
                not isinstance(raw, bool)
                and isinstance(raw, (int, float))
                and raw == raw
                and raw > value
            )

        self._rows = [r for r in self._rows if _ok(r.get(field))]
        return self

    def lt(self, field: str, value):
        def _ok(raw):
            return (
                not isinstance(raw, bool)
                and isinstance(raw, (int, float))
                and raw == raw
                and raw < value
            )

        self._rows = [r for r in self._rows if _ok(r.get(field))]
        return self

    def in_(self, field: str, vals):
        vals_list = list(vals)
        self.in_calls.append((field, vals_list))
        allowed = set(vals_list)
        self._rows = [r for r in self._rows if r.get(field) in allowed]
        return self

    def order(self, field: str, desc: bool = False):
        self.order_calls.append((field, desc))
        return self

    def range(self, start: int, end: int):
        self._range = (start, end)
        return self

    def limit(self, count: int):
        self._limit = count
        return self

    def execute(self):
        if self._fail_on == self.name:
            raise RuntimeError(f"boom on {self.name}")
        rows = list(self._rows)
        for field, desc in reversed(self.order_calls):
            rows.sort(key=lambda r: (r.get(field) is not None, str(r.get(field) or "")), reverse=desc)
        if self._range is not None:
            start, end = self._range
            rows = rows[start:end + 1]
        if self._limit is not None:
            rows = rows[:self._limit]
        return _Resp(rows)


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
    user_id: str = "u-1",
    status: str = "completed",
    sitting_id: str | None = None,
    class_assignment_item_id: str | None = None,
    full_test_attempt_id: str | None = None,
    content_purged_at: str | None = None,
    audio_purged_at: str | None = None,
    started_at: str | None = _T1,
    last_accessed_at: str | None = None,
) -> dict:
    return {
        "id": session_id,
        "user_id": user_id,
        "status": status,
        "sitting_id": sitting_id,
        "class_assignment_item_id": class_assignment_item_id,
        "full_test_attempt_id": full_test_attempt_id,
        "content_purged_at": content_purged_at,
        "audio_purged_at": audio_purged_at,
        "started_at": started_at,
        "last_accessed_at": last_accessed_at,
    }


async def _call(
    db: _FakeDB,
    user_id: str = "u-1",
    now: datetime = _NOW,
    *,
    window: ContentWindow = DEFAULT_WINDOW,
    window_error: Exception | None = None,
):
    from fastapi import Response

    async def _auth(_hdr):
        return {"id": user_id}

    class _FixedDatetime(datetime):
        @classmethod
        def now(cls, tz=None):
            return now if tz is not None else now.replace(tzinfo=None)

    def _window_fn(_uid, _now=None, *, strict: bool = False):
        if window_error is not None:
            raise window_error
        return window

    resp = Response()
    with patch.object(mod, "supabase_admin", db), \
         patch.object(mod, "get_supabase_user", side_effect=_auth), \
         patch.object(mod, "datetime", _FixedDatetime), \
         patch.object(mod.retention_policy, "content_window", side_effect=_window_fn):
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
        {"id": "r-p1-in", "session_id": "s-p1-in", "question_id": "q-1"},
        {"id": "r-p3-in", "session_id": "s-p3-in", "question_id": "q-3"},
    ]
    questions = [
        {"id": "q-1", "session_id": "s-p1-in", "question_text": "Do you work or study?"},
        {"id": "q-3", "session_id": "s-p3-in", "question_text": "Why do people move to cities?"},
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
        responses.append({"id": rid, "session_id": sid, "question_id": qid})
        variant = "  Describe   YOUR hometown " if idx % 2 == 0 else "describe your hometown"
        questions.append({"id": qid, "session_id": sid, "question_text": variant})

    marks.append(_mark("r-q2", "s-q2", 3, 35.0, recorded_at=_T2))
    sessions.append(_session("s-q2"))
    responses.append({"id": "r-q2", "session_id": "s-q2", "question_id": "q-2"})
    questions.append({"id": "q-2", "session_id": "s-q2", "question_text": "How has technology changed education?"})

    long_q = "X" * 200
    marks.append(_mark("r-q3", "s-q3", 1, 22.0, recorded_at=_T3))
    sessions.append(_session("s-q3"))
    responses.append({"id": "r-q3", "session_id": "s-q3", "question_id": "q-3"})
    questions.append({"id": "q-3", "session_id": "s-q3", "question_text": long_q})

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
    responses = [{"id": "r-ft", "session_id": "s-ft", "question_id": "q-ft"}]
    questions = [{"id": "q-ft", "session_id": "s-ft", "question_text": "What makes a good leader?"}]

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
        {"id": "r-del-1", "session_id": "s-del-1", "question_id": "q-missing"},
        {"id": "r-del-2", "session_id": "s-del-2", "question_id": None},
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
    responses = [
        {"id": "r-1", "session_id": "s-1", "question_id": "q-1"},
        {"id": "r-2", "session_id": "s-2", "question_id": "q-2"},
    ]
    questions = [
        {"id": "q-1", "session_id": "s-1", "question_text": "Q1"},
        {"id": "q-2", "session_id": "s-2", "question_text": "Q2"},
    ]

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
    responses = [{"id": "r-1", "session_id": "s-1", "question_id": "q-1"}]
    questions = [{"id": "q-1", "session_id": "s-1", "question_text": "Q1"}]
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
    responses = [{"id": "r-1", "session_id": "s-1", "question_id": "q-1"}]
    questions = [{"id": "q-1", "session_id": "s-1", "question_text": "What do you think?"}]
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
             patch.object(mod, "datetime", _FixedDatetime), \
             patch.object(mod.retention_policy, "content_window", return_value=DEFAULT_WINDOW):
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


@pytest.mark.asyncio
async def test_content_purged_session_hidden_and_skips_response_question_reads():
    marks = [_mark("r-purged", "s-purged", 1, 10.0, recorded_at=_T1)]
    sessions = [_session("s-purged", content_purged_at=_T1)]
    responses = [{"id": "r-purged", "session_id": "s-purged", "question_id": "q-purged"}]
    questions = [{"id": "q-purged", "session_id": "s-purged", "question_text": "Should stay hidden"}]

    db = _FakeDB(marks=marks, sessions=sessions, responses=responses, questions=questions)
    out, _ = await _call(db)
    assert out.items == []
    assert not any(t.name in ("responses", "questions") for t in db.tables_seen)


@pytest.mark.asyncio
async def test_closed_view_window_and_default_cutoff_hide_sessions_while_open_keeps_them():
    old_session_ts = (_NOW - timedelta(days=90)).isoformat()
    marks = [_mark("r-old", "s-old", 1, 10.0, recorded_at=_T1)]
    sessions = [_session("s-old", started_at=old_session_ts, last_accessed_at=None)]
    responses = [{"id": "r-old", "session_id": "s-old", "question_id": "q-old"}]
    questions = [{"id": "q-old", "session_id": "s-old", "question_text": "Old session prompt"}]

    # 1. Closed post-entitlement window -> returns empty immediately with 0 DB reads.
    closed_window = ContentWindow("until", _NOW - timedelta(seconds=1))
    db_closed = _FakeDB(marks=marks, sessions=sessions, responses=responses, questions=questions)
    out_closed, _ = await _call(db_closed, window=closed_window)
    assert out_closed.items == []
    assert db_closed.tables_seen == []

    # 2. Default window (60d cutoff) -> session older than 60d hidden, 0 responses/questions reads.
    db_default = _FakeDB(marks=marks, sessions=sessions, responses=responses, questions=questions)
    out_default, _ = await _call(db_default, window=DEFAULT_WINDOW)
    assert out_default.items == []
    assert not any(t.name in ("responses", "questions") for t in db_default.tables_seen)

    # 3. Open window -> no age cutoff, session remains visible.
    db_open = _FakeDB(marks=marks, sessions=sessions, responses=responses, questions=questions)
    out_open, _ = await _call(db_open, window=OPEN_WINDOW)
    assert len(out_open.items) == 1
    assert out_open.items[0].session_id == "s-old"


@pytest.mark.asyncio
async def test_other_owner_session_hidden_and_audio_only_purged_session_kept():
    marks = [
        _mark("r-foreign", "s-foreign", 1, 8.0, user_id="u-1", recorded_at=_T1),
        _mark("r-audio-purged", "s-audio-purged", 1, 14.0, user_id="u-1", recorded_at=_T2),
    ]
    sessions = [
        _session("s-foreign", user_id="u-other"),
        _session("s-audio-purged", user_id="u-1", audio_purged_at=_T1, content_purged_at=None),
    ]
    responses = [
        {"id": "r-foreign", "session_id": "s-foreign", "question_id": "q-foreign"},
        {"id": "r-audio-purged", "session_id": "s-audio-purged", "question_id": "q-audio-purged"},
    ]
    questions = [
        {"id": "q-foreign", "session_id": "s-foreign", "question_text": "Foreign user prompt"},
        {"id": "q-audio-purged", "session_id": "s-audio-purged", "question_text": "Still visible after audio purge"},
    ]

    db = _FakeDB(marks=marks, sessions=sessions, responses=responses, questions=questions)
    out, _ = await _call(db, user_id="u-1")
    assert [i.session_id for i in out.items] == ["s-audio-purged"]
    assert out.items[0].question_text == "Still visible after audio purge"

    # Also verify Python defense-in-depth inside _select_short_answer_top_candidates directly.
    candidates, _ = mod._extract_short_answer_candidates(
        marks,
        user_id="u-1",
        cutoff=_NOW - timedelta(days=30),
        thresholds={1: 30.0, 3: 50.0},
    )
    top, valid_map = mod._select_short_answer_top_candidates(
        candidates,
        [
            _session("s-foreign", user_id="u-other"),
            _session("s-audio-purged", user_id="u-1", content_purged_at=_T1),
        ],
        user_id="u-1",
        window=DEFAULT_WINDOW,
        now=_NOW,
    )
    assert top == []
    assert valid_map == {}


@pytest.mark.asyncio
async def test_listen_only_question_redacted_for_in_progress_and_revealed_for_completed():
    marks = [
        _mark("r-prog", "s-prog", 1, 10.0, recorded_at=_T1),
        _mark("r-done", "s-done", 3, 20.0, recorded_at=_T2),
    ]
    sessions = [
        _session("s-prog", status="in_progress"),
        _session("s-done", status="completed"),
    ]
    responses = [
        {"id": "r-prog", "session_id": "s-prog", "question_id": "q-prog"},
        {"id": "r-done", "session_id": "s-done", "question_id": "q-done"},
    ]
    questions = [
        {"id": "q-prog", "session_id": "s-prog", "question_text": "Hidden audio-only prompt", "listen_only": True},
        {"id": "q-done", "session_id": "s-done", "question_text": "Revealed completed prompt", "listen_only": True},
    ]

    db = _FakeDB(marks=marks, sessions=sessions, responses=responses, questions=questions)
    out, _ = await _call(db)
    by_session = {item.session_id: item for item in out.items}
    assert by_session["s-prog"].question_text is None
    assert by_session["s-done"].question_text == "Revealed completed prompt"


@pytest.mark.asyncio
async def test_content_window_failure_raises_503_via_safe_error():
    from fastapi import HTTPException

    db = _FakeDB()
    with pytest.raises(HTTPException) as exc_info:
        await _call(db, window_error=RuntimeError("retention backend down"))
    assert exc_info.value.status_code == 503
    assert db.tables_seen == []


@pytest.mark.asyncio
async def test_strict_content_window_propagates_flag_and_entitlement_failures_as_503():
    from fastapi import HTTPException, Response
    from services import entitlements as ent_mod
    from services import runtime_flags as rf_mod

    async def _auth(_hdr):
        return {"id": "u-1"}

    class _FixedDatetime(datetime):
        @classmethod
        def now(cls, tz=None):
            return _NOW if tz is not None else _NOW.replace(tzinfo=None)

    # 1. runtime_flags.is_enabled_strict raises -> strict=True fails closed with 503 and 0 DB reads.
    db_flag = _FakeDB(marks=[_mark("r-1", "s-1", 1, 10.0)], sessions=[_session("s-1")])
    with patch.object(mod, "supabase_admin", db_flag), \
         patch.object(mod, "get_supabase_user", side_effect=_auth), \
         patch.object(mod, "datetime", _FixedDatetime), \
         patch.object(rf_mod, "is_enabled_strict", side_effect=RuntimeError("flag lookup failed")):
        with pytest.raises(HTTPException) as exc_info:
            await mod.get_short_answers(Response(), authorization="Bearer test-token")
    assert exc_info.value.status_code == 503
    assert db_flag.tables_seen == []

    # 2. entitlements.list_access raises while flag is enabled -> fails closed with 503 and 0 DB reads.
    db_ent = _FakeDB(marks=[_mark("r-1", "s-1", 1, 10.0)], sessions=[_session("s-1")])
    with patch.object(mod, "supabase_admin", db_ent), \
         patch.object(mod, "get_supabase_user", side_effect=_auth), \
         patch.object(mod, "datetime", _FixedDatetime), \
         patch.object(rf_mod, "is_enabled_strict", return_value=True), \
         patch.object(ent_mod, "list_access", side_effect=RuntimeError("entitlements down")):
        with pytest.raises(HTTPException) as exc_info:
            await mod.get_short_answers(Response(), authorization="Bearer test-token")
    assert exc_info.value.status_code == 503
    assert db_ent.tables_seen == []

    # 3. entitlements.fetch_membership_course_ids raises -> fails closed with 503 and 0 DB reads.
    db_mem = _FakeDB(marks=[_mark("r-1", "s-1", 1, 10.0)], sessions=[_session("s-1")])
    with patch.object(mod, "supabase_admin", db_mem), \
         patch.object(mod, "get_supabase_user", side_effect=_auth), \
         patch.object(mod, "datetime", _FixedDatetime), \
         patch.object(rf_mod, "is_enabled_strict", return_value=True), \
         patch.object(ent_mod, "list_access", return_value=[]), \
         patch.object(ent_mod, "fetch_membership_course_ids", side_effect=RuntimeError("memberships down")):
        with pytest.raises(HTTPException) as exc_info:
            await mod.get_short_answers(Response(), authorization="Bearer test-token")
    assert exc_info.value.status_code == 503
    assert db_mem.tables_seen == []


@pytest.mark.asyncio
async def test_short_answer_marks_pages_past_5_pages_deterministically_with_equal_timestamps(monkeypatch):
    # 18 eligible marks sharing the exact same recorded_at across 6 pages (page_size=3),
    # with the shortest answer ("r-00", 4.0s) sorted to the very last page by response_id desc.
    monkeypatch.setattr(mod, "_MARKS_PAGE_SIZE", 3)
    same_ts = _T1
    marks = []
    sessions = []
    responses = []
    questions = []
    for idx in range(18):
        rid = f"r-{idx:02d}"
        sid = f"s-{idx:02d}"
        qid = f"q-{idx:02d}"
        dur = 4.0 if idx == 0 else 10.0 + idx
        marks.append(_mark(rid, sid, 1, dur, recorded_at=same_ts))
        sessions.append(_session(sid))
        responses.append({"id": rid, "session_id": sid, "question_id": qid})
        questions.append({"id": qid, "session_id": sid, "question_text": f"Prompt {idx}"})

    db = _FakeDB(marks=marks, sessions=sessions, responses=responses, questions=questions)
    out, _ = await _call(db)
    assert out.items[0].session_id == "s-00"
    assert out.items[0].seconds == 4
    mark_tables = [t for t in db.tables_seen if t.name == "speaking_progress_marks"]
    # 18 rows at page size 3 -> 6 full pages + 1 empty final page = 7 queries (past old 5-page cap).
    assert len(mark_tables) == 7
    assert mark_tables[0].order_calls == [("recorded_at", True), ("response_id", True)]
    # Session query applies SQL sitting_id & class_assignment_item_id null filters.
    sess_tables = [t for t in db.tables_seen if t.name == "sessions"]
    assert ("sitting_id", "null") in sess_tables[0].is_calls
    assert ("class_assignment_item_id", "null") in sess_tables[0].is_calls


@pytest.mark.asyncio
async def test_mismatched_response_or_question_session_id_redacts_question_text():
    marks = [
        _mark("r-bad-resp", "s-1", 1, 8.0, recorded_at=_T1),
        _mark("r-bad-q", "s-2", 1, 9.0, recorded_at=_T2),
        _mark("r-good", "s-3", 1, 10.0, recorded_at=_T3),
    ]
    sessions = [_session("s-1"), _session("s-2"), _session("s-3")]
    responses = [
        {"id": "r-bad-resp", "session_id": "s-other", "question_id": "q-1"},
        {"id": "r-bad-q", "session_id": "s-2", "question_id": "q-2"},
        {"id": "r-good", "session_id": "s-3", "question_id": "q-3"},
    ]
    questions = [
        {"id": "q-1", "session_id": "s-1", "question_text": "Leak via response"},
        {"id": "q-2", "session_id": "s-other", "question_text": "Leak via question"},
        {"id": "q-3", "session_id": "s-3", "question_text": "Valid question"},
    ]

    db = _FakeDB(marks=marks, sessions=sessions, responses=responses, questions=questions)
    out, _ = await _call(db)
    by_session = {item.session_id: item for item in out.items}
    assert by_session["s-1"].question_text is None
    assert by_session["s-2"].question_text is None
    assert by_session["s-3"].question_text == "Valid question"


@pytest.mark.asyncio
async def test_null_session_id_on_response_or_question_redacts_text_and_skips_unmatched_question_fetch():
    marks = [
        _mark("r-null-resp", "s-1", 1, 8.0, recorded_at=_T1),
        _mark("r-null-q", "s-2", 1, 9.0, recorded_at=_T2),
        _mark("r-ok", "s-3", 1, 10.0, recorded_at=_T3),
    ]
    sessions = [_session("s-1"), _session("s-2"), _session("s-3")]
    responses = [
        {"id": "r-null-resp", "session_id": None, "question_id": "q-should-not-fetch"},
        {"id": "r-null-q", "session_id": "s-2", "question_id": "q-null-sid"},
        {"id": "r-ok", "session_id": "s-3", "question_id": "q-ok"},
    ]
    questions = [
        {"id": "q-should-not-fetch", "session_id": "s-1", "question_text": "Must not be fetched"},
        {"id": "q-null-sid", "session_id": None, "question_text": "Missing question session_id"},
        {"id": "q-ok", "session_id": "s-3", "question_text": "Matched question"},
    ]

    db = _FakeDB(marks=marks, sessions=sessions, responses=responses, questions=questions)
    out, _ = await _call(db)
    by_session = {item.session_id: item for item in out.items}
    assert by_session["s-1"].question_text is None
    assert by_session["s-2"].question_text is None
    assert by_session["s-3"].question_text == "Matched question"
    # Unmatched response with session_id=None must never even be included in questions.in_("id", ...)
    q_tables = [t for t in db.tables_seen if t.name == "questions"]
    assert len(q_tables) == 1
    assert "q-should-not-fetch" not in q_tables[0].in_calls[0][1]


@pytest.mark.asyncio
async def test_keyset_pagination_survives_concurrent_insert_and_fails_closed_at_page_ceiling(monkeypatch):
    from fastapi import HTTPException

    monkeypatch.setattr(mod, "_MARKS_PAGE_SIZE", 2)
    monkeypatch.setattr(mod, "_SHORT_ANSWER_MAX_PAGES", 4)
    same_ts = _T1
    marks = [
        _mark("r-04", "s-04", 1, 20.0, recorded_at=same_ts),
        _mark("r-03", "s-03", 1, 18.0, recorded_at=same_ts),
        _mark("r-02", "s-02", 1, 16.0, recorded_at=same_ts),
        _mark("r-01", "s-01", 1, 5.0, recorded_at=same_ts),
    ]
    sessions = [_session(m["session_id"]) for m in marks]
    responses = [{"id": m["response_id"], "session_id": m["session_id"], "question_id": f"q-{m['response_id']}"} for m in marks]
    questions = [{"id": f"q-{m['response_id']}", "session_id": m["session_id"], "question_text": f"Q {m['response_id']}"} for m in marks]

    db = _FakeDB(marks=marks, sessions=sessions, responses=responses, questions=questions)
    orig_table = db.table
    marks_calls = 0

    def _table_with_concurrent_insert(name: str):
        nonlocal marks_calls
        if name == "speaking_progress_marks":
            marks_calls += 1
            if marks_calls == 2:
                # Concurrent insert of a newer mark while paging must NOT duplicate r-03 or drop r-01.
                db._data["speaking_progress_marks"].insert(
                    0, _mark("r-99", "s-99", 1, 25.0, recorded_at=_NOW.isoformat())
                )
        return orig_table(name)

    db.table = _table_with_concurrent_insert  # type: ignore[method-assign]
    out, _ = await _call(db)
    assert out.items[0].session_id == "s-01"
    assert out.items[0].seconds == 5
    mark_tables = [t for t in db.tables_seen if t.name == "speaking_progress_marks"]
    assert any("and(recorded_at.eq." in expr for t in mark_tables for expr in t.or_calls)

    # Exceeding _SHORT_ANSWER_MAX_PAGES without exhausting rows fails closed with 503.
    monkeypatch.setattr(mod, "_SHORT_ANSWER_MAX_PAGES", 2)
    full_marks = [_mark(f"r-{i:02d}", f"s-{i:02d}", 1, 10.0, recorded_at=same_ts) for i in range(6)]
    db_ceiling = _FakeDB(marks=full_marks, sessions=[_session(m["session_id"]) for m in full_marks])
    with pytest.raises(HTTPException) as exc_info:
        await _call(db_ceiling)
    assert exc_info.value.status_code == 503
