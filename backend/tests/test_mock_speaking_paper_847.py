"""Behavioral tests for Mục 847 (D-1075) PR 1 — MOCK-SPEAKING-PAPER-1."""

from __future__ import annotations

import asyncio
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest
from fastapi import HTTPException

sys.path.insert(0, str(Path(__file__).parent.parent))

from config import settings  # noqa: E402
from routers import questions as questions_router  # noqa: E402
from routers import sessions as sessions_router  # noqa: E402
from services import mock_exam_service as svc  # noqa: E402


NOW = datetime(2026, 12, 24, 12, 0, 0, tzinfo=timezone.utc)


def _iso(hours: float) -> str:
    return (NOW + timedelta(hours=hours)).isoformat()


class _FakeQuery:
    def __init__(self, table_name, rows, *, exc=None, log=None):
        self._table = table_name
        self._rows = list(rows)
        self._exc = exc
        self._log = log
        self._ops = []
        self._eq = []
        self._in = []
        self._neq = []
        self._is_null = []
        self._ilike = []
        self._orders = []
        self._limit = None
        self._update = None
        self._insert = None
        self._not = False

    def select(self, cols="*", *args, **kwargs):
        self._ops.append(("select", cols))
        return self

    def insert(self, payload):
        self._insert = payload if isinstance(payload, list) else [payload]
        return self

    def update(self, payload):
        self._update = payload
        return self

    def delete(self):
        return self

    @property
    def not_(self):
        self._not = True
        return self

    def eq(self, col, val):
        self._eq.append((col, val))
        return self

    def in_(self, col, vals):
        if self._not:
            self._neq.append((col, {str(v) for v in vals}))
            self._not = False
        else:
            self._in.append((col, {str(v) for v in vals}))
        return self

    def is_(self, col, val):
        if val == "null":
            self._is_null.append(col)
        return self

    def ilike(self, col, pattern):
        self._ilike.append((col, pattern))
        return self

    def order(self, col, desc=False):
        self._orders.append((col, desc))
        return self

    def limit(self, n):
        self._limit = n
        return self

    def _matches(self, row):
        if any(str(row.get(c)) != str(v) for c, v in self._eq):
            return False
        if any(str(row.get(c)) not in vals for c, vals in self._in):
            return False
        if any(str(row.get(c)) in vals for c, vals in self._neq):
            return False
        if any(row.get(c) is not None for c in self._is_null):
            return False
        return True

    def execute(self):
        if self._log is not None:
            self._log.append((self._table, list(self._ops), list(self._ilike), list(self._orders)))
        if self._exc is not None:
            raise self._exc
        if self._insert is not None:
            inserted = [dict(r, id=r.get("id") or f"q-{i}") for i, r in enumerate(self._insert, 1)]
            self._rows.extend(inserted)
            return SimpleNamespace(data=inserted)
        matched = [r for r in self._rows if self._matches(r)]
        if self._update is not None:
            for r in matched:
                r.update(self._update)
            return SimpleNamespace(data=[dict(r) for r in matched])
        out = [dict(r) for r in matched]
        for col, desc in reversed(self._orders):
            out.sort(key=lambda r: (r.get(col) is None, r.get(col)), reverse=desc)
        if self._limit is not None:
            out = out[: self._limit]
        return SimpleNamespace(data=out)


class _FakeDB:
    def __init__(self, tables, *, errors=None, rpc_handler=None):
        self._tables = {k: list(v) for k, v in tables.items()}
        self._errors = dict(errors or {})
        self._rpc_handler = rpc_handler
        self.log = []
        self.rpc_calls = []

    def table(self, name):
        return _FakeQuery(name, self._tables.get(name, []), exc=self._errors.get(name), log=self.log)

    def rpc(self, name, params):
        self.rpc_calls.append((name, dict(params)))
        if self._rpc_handler is None:
            raise AssertionError(f"Unexpected RPC {name}")
        return SimpleNamespace(execute=lambda: self._rpc_handler(name, params))


def _mock_exam(**overrides):
    row = {
        "id": "exam-1",
        "code": "MOCK-1",
        "status": "published",
        "speaking_topic_set": {
            "part1": ["Work", "Travel", "Food"],
            "part2": {"topic": "Describe a memorable river"},
            "part3": {"topic": "Water and environment"},
        },
        "total_minutes": 150,
        "reading_minutes": 60,
        "writing_minutes": 60,
        "active_section": "not_started",
    }
    row.update(overrides)
    return row


def _mock_sitting(**overrides):
    row = {
        "id": "sit-1",
        "mock_exam_id": "exam-1",
        "user_id": "u-1",
        "assigned_skills": ["listening", "reading", "writing", "speaking"],
        "status": "speaking_pending",
        "sealed": True,
        "speaking_completed_at": None,
    }
    row.update(overrides)
    return row


def test_get_exam_content_for_sitting_never_leaks_speaking_topic_set():
    exam = _mock_exam(
        speaking_topic_set={
            "part1": [{"title": "Secret Work", "questions": [{"question_text": "SECRET Q1"}]}],
            "part2": {"title": "Secret Trip", "questions": [{"question_text": "SECRET CUE"}]},
        }
    )
    db = _FakeDB({"mock_exams": [exam]})
    with patch.object(svc, "supabase_admin", db):
        content = svc.get_exam_content_for_sitting(_mock_sitting())
    assert content["speaking_topic_set"] == {}
    assert content["has_speaking"] is True
    assert "Secret" not in str(content)
    assert "SECRET" not in str(content)

    with patch.object(svc, "supabase_admin", db):
        no_spk = svc.get_exam_content_for_sitting(_mock_sitting(assigned_skills=["reading"]))
    assert no_spk["speaking_topic_set"] == {}
    assert no_spk["has_speaking"] is False


def test_deterministic_session_id_depends_on_secret_and_attempt():
    with patch.object(settings, "SUPABASE_SERVICE_KEY", "secret-A"):
        id0 = svc.deterministic_mock_speaking_session_id("sit-1", "u-1", 0)
        id0_again = svc.deterministic_mock_speaking_session_id("sit-1", "u-1", 0)
        id1 = svc.deterministic_mock_speaking_session_id("sit-1", "u-1", 1)
    with patch.object(settings, "SUPABASE_SERVICE_KEY", "secret-B"):
        id0_other_secret = svc.deterministic_mock_speaking_session_id("sit-1", "u-1", 0)
    assert id0 == id0_again
    assert id0 != id1
    assert id0 != id0_other_secret


def test_resolve_mock_speaking_topic_for_all_three_parts():
    exam = _mock_exam()
    assert svc.resolve_mock_speaking_topic(exam, 1) == "Work|||Travel|||Food"
    assert svc.resolve_mock_speaking_topic(exam, 2) == "Describe a memorable river"
    assert svc.resolve_mock_speaking_topic(exam, 3) == "Water and environment"

    # Part 3 falls back to Part 2 when Part 3 absent
    exam_no_p3 = _mock_exam(speaking_topic_set={"part1": ["Home"], "part2": "My hometown"})
    assert svc.resolve_mock_speaking_topic(exam_no_p3, 1) == "Home|||Home|||Home"
    assert svc.resolve_mock_speaking_topic(exam_no_p3, 2) == "My hometown"
    assert svc.resolve_mock_speaking_topic(exam_no_p3, 3) == "My hometown"


def test_bind_session_to_sitting_rejects_after_speaking_completed():
    db = _FakeDB({"mock_exam_sittings": [_mock_sitting(speaking_completed_at=_iso(-1))]})
    with patch.object(svc, "supabase_admin", db):
        with pytest.raises(svc.SittingConflictError):
            svc.bind_session_to_sitting("s-1", "u-1", "sit-1")


def test_admin_record_speaking_does_not_mix_expired_attempt_with_retried_attempt():
    sessions = [
        {
            "id": "old-p1",
            "sitting_id": "sit-1",
            "part": 1,
            "status": "completed",
            "started_at": _iso(-30),
            "resume_expires_at": _iso(-6),
            "full_test_attempt_id": "att-old",
        },
        {
            "id": "new-p1",
            "sitting_id": "sit-1",
            "part": 1,
            "status": "completed",
            "started_at": _iso(-2),
            "resume_expires_at": _iso(22),
            "full_test_attempt_id": "att-new",
        },
        {
            "id": "new-p2",
            "sitting_id": "sit-1",
            "part": 2,
            "status": "completed",
            "started_at": _iso(-1.5),
            "resume_expires_at": _iso(22.5),
            "full_test_attempt_id": "att-new",
        },
    ]
    responses = [
        {"session_id": "old-p1"},
        {"session_id": "new-p1"},
        {"session_id": "new-p2"},
    ]
    db = _FakeDB(
        {
            "mock_exam_sittings": [_mock_sitting()],
            "sessions": sessions,
            "responses": responses,
        }
    )
    with (
        patch.object(svc, "supabase_admin", db),
        patch.object(svc, "_reconcile_terminal", side_effect=lambda sid: svc.get_sitting(sid)),
    ):
        updated = svc.admin_record_speaking("sit-1", "admin-1", allow_partial=True)
    assert set(updated["speaking_session_ids"]) == {"new-p1", "new-p2"}
    assert "old-p1" not in updated["speaking_session_ids"]


def test_create_session_returns_active_part1_without_topic_compare():
    now_utc = datetime.now(timezone.utc)
    active_p1 = {
        "id": "p1-existing",
        "user_id": "u-1",
        "mode": "test_full",
        "part": 1,
        "topic": "Old|||Exam|||Topics",
        "started_at": (now_utc - timedelta(hours=1)).isoformat(),
        "status": "in_progress",
        "sitting_id": "sit-1",
        "full_test_attempt_id": "att-1",
        "resume_expires_at": (now_utc + timedelta(hours=23)).isoformat(),
    }
    db = _FakeDB(
        {
            "users": [{"id": "u-1", "is_active": True}],
            "mock_exam_sittings": [_mock_sitting()],
            "mock_exams": [_mock_exam()],
            "sessions": [active_p1],
        }
    )
    body = sessions_router.CreateSessionBody(
        mode="test_full",
        part=1,
        topic="Different topic from client",
        sitting_id="sit-1",
    )
    with (
        patch.object(sessions_router, "supabase_admin", db),
        patch.object(svc, "supabase_admin", db),
        patch.object(sessions_router, "get_supabase_user", AsyncMock(return_value={"id": "u-1"})),
        patch.object(sessions_router, "bind_owned_attempt"),
        patch.object(
            sessions_router,
            "_require_permission",
            side_effect=AssertionError("mock must bypass _require_permission"),
        ),
        patch.object(
            sessions_router,
            "get_user_session_quota",
            side_effect=AssertionError("mock must bypass quota"),
        ),
    ):
        out = asyncio.run(sessions_router.create_session(body, authorization="Bearer t"))
    assert out["session_id"] == "p1-existing"
    assert db.rpc_calls == []


def test_create_session_mock_always_uses_v3_and_exempts_perm_and_quota():
    created_row = {
        "id": "mock-p1-det",
        "user_id": "u-1",
        "mode": "test_full",
        "part": 1,
        "topic": "Work|||Travel|||Food",
        "started_at": _iso(0),
        "status": "in_progress",
        "sitting_id": None,
        "full_test_attempt_id": "att-det",
        "resume_expires_at": _iso(24),
    }

    def rpc_handler(name, params):
        # Simulate v4 missing -> fallback MUST be v3 keeping p_session_id
        if name == "fn_create_session_daily_capped_v4":
            err = RuntimeError("missing v4")
            err.code = "PGRST202"
            err.message = "Could not find the function public.fn_create_session_daily_capped_v4"
            raise err
        assert name == "fn_create_session_daily_capped_v3"
        assert params["p_topic"] == "Work|||Travel|||Food"
        assert params["p_session_id"] == expected_id
        return SimpleNamespace(data=[dict(created_row, id=params["p_session_id"])])

    with patch.object(settings, "SUPABASE_SERVICE_KEY", "srv-secret"):
        expected_id = svc.deterministic_mock_speaking_session_id("sit-1", "u-1", 0)

    db = _FakeDB(
        {
            "users": [{"id": "u-1", "is_active": True}],
            "mock_exam_sittings": [_mock_sitting()],
            "mock_exams": [_mock_exam()],
            "sessions": [dict(created_row, id=expected_id)],
            "responses": [],
        },
        rpc_handler=rpc_handler,
    )
    body = sessions_router.CreateSessionBody(
        mode="test_full",
        part=1,
        topic="Tab Leftover Topic",
        sitting_id="sit-1",
    )
    with (
        patch.object(settings, "SUPABASE_SERVICE_KEY", "srv-secret"),
        patch.object(settings, "CORE_ATTEMPT_EVIDENCE_ENABLED", True),
        patch.object(settings, "SPEAKING_CREATION_RECEIPT_ENABLED", True),
        patch.object(sessions_router, "supabase_admin", db),
        patch.object(svc, "supabase_admin", db),
        patch.object(sessions_router, "get_supabase_user", AsyncMock(return_value={"id": "u-1"})),
        patch.object(sessions_router, "bind_owned_attempt"),
        patch.object(sessions_router, "admit_start"),
        patch.object(
            sessions_router,
            "_require_permission",
            side_effect=HTTPException(403, "no test_full"),
        ),
        patch.object(
            sessions_router,
            "get_user_session_quota",
            return_value={"unlimited": False, "used": 99, "limit": 1},
        ),
        patch.object(sessions_router.staff_guard, "holds_admin_privilege", return_value=False),
    ):
        out = asyncio.run(sessions_router.create_session(body, authorization="Bearer t"))

    assert out["session_id"] == expected_id
    assert out["topic"] == "Work|||Travel|||Food"
    assert [c[0] for c in db.rpc_calls] == [
        "fn_create_session_daily_capped_v4",
        "fn_create_session_daily_capped_v3",
    ]


def test_create_session_rejects_preseeded_orphan_with_responses():
    with patch.object(settings, "SUPABASE_SERVICE_KEY", "srv-secret"):
        expected_id = svc.deterministic_mock_speaking_session_id("sit-1", "u-1", 0)
    preseeded = {
        "id": expected_id,
        "user_id": "u-1",
        "mode": "test_full",
        "part": 1,
        "topic": "Work|||Travel|||Food",
        "started_at": _iso(-1),
        "status": "in_progress",
        "sitting_id": None,
        "full_test_attempt_id": "att-pre",
        "resume_expires_at": _iso(23),
    }
    db = _FakeDB(
        {
            "users": [{"id": "u-1", "is_active": True}],
            "mock_exam_sittings": [_mock_sitting()],
            "mock_exams": [_mock_exam()],
            "sessions": [preseeded],
            "responses": [{"id": "resp-1", "session_id": expected_id}],
        },
        rpc_handler=lambda _n, _p: SimpleNamespace(data=[preseeded]),
    )
    body = sessions_router.CreateSessionBody(
        mode="test_full", part=1, topic="Work", sitting_id="sit-1"
    )
    with (
        patch.object(settings, "SUPABASE_SERVICE_KEY", "srv-secret"),
        patch.object(settings, "CORE_ATTEMPT_EVIDENCE_ENABLED", False),
        patch.object(sessions_router, "supabase_admin", db),
        patch.object(svc, "supabase_admin", db),
        patch.object(sessions_router, "get_supabase_user", AsyncMock(return_value={"id": "u-1"})),
        patch.object(sessions_router, "admit_start"),
        patch.object(sessions_router.staff_guard, "holds_admin_privilege", return_value=False),
    ):
        with pytest.raises(HTTPException) as exc:
            asyncio.run(sessions_router.create_session(body, authorization="Bearer t"))
    assert exc.value.status_code == 409


def test_create_session_rejects_other_users_sitting_before_rpc():
    db = _FakeDB(
        {
            "users": [{"id": "u-1", "is_active": True}],
            "mock_exam_sittings": [_mock_sitting(user_id="other-user")],
            "mock_exams": [_mock_exam()],
        }
    )
    body = sessions_router.CreateSessionBody(
        mode="test_full", part=1, topic="Work", sitting_id="sit-1"
    )
    with (
        patch.object(sessions_router, "supabase_admin", db),
        patch.object(svc, "supabase_admin", db),
        patch.object(sessions_router, "get_supabase_user", AsyncMock(return_value={"id": "u-1"})),
    ):
        with pytest.raises(HTTPException) as exc:
            asyncio.run(sessions_router.create_session(body, authorization="Bearer t"))
    assert exc.value.status_code == 403
    assert db.rpc_calls == []


def test_require_speaking_entitlement_exempts_only_valid_mock_test_full():
    db = _FakeDB(
        {
            "users": [{"id": "u-1", "is_active": True}],
            "mock_exam_sittings": [_mock_sitting()],
        }
    )
    with (
        patch.object(sessions_router, "supabase_admin", db),
        patch.object(svc, "supabase_admin", db),
        patch.object(
            sessions_router,
            "_require_permission",
            side_effect=HTTPException(403, "no test_full"),
        ),
    ):
        # Valid sealed mock test_full -> EXEMPT
        sessions_router.require_speaking_entitlement(
            "u-1", {"sitting_id": "sit-1", "mode": "test_full"}
        )
        # Non-test_full mode -> NOT exempt
        with pytest.raises(HTTPException) as exc:
            sessions_router.require_speaking_entitlement(
                "u-1", {"sitting_id": "sit-1", "mode": "practice"}
            )
        assert exc.value.status_code == 403


def test_extract_snapshot_and_library_503_on_db_error():
    snap_exam = _mock_exam(
        speaking_topic_set={
            "part1": [
                {"title": f"T{t}", "questions": [{"question_text": f"T{t}Q{i}"} for i in range(1, 4)]}
                for t in range(1, 4)
            ],
            "part2": {
                "title": "Cue Topic",
                "questions": [{"question_text": "Describe X", "cue_card_bullets": ["b1"]}],
            },
            "part3": {
                "title": "P3 Topic",
                "questions": [{"question_text": f"P3Q{i}"} for i in range(1, 6)],
            },
        }
    )
    p1 = svc.extract_mock_snapshot_questions(snap_exam, 1, "s1")
    p2 = svc.extract_mock_snapshot_questions(snap_exam, 2, "s2")
    p3 = svc.extract_mock_snapshot_questions(snap_exam, 3, "s3")
    assert len(p1) == 9 and p1[0]["subtopic"] == "T1" and p1[8]["subtopic"] == "T3"
    assert len(p2) == 1 and p2[0]["question_text"] == "Describe X"
    assert len(p3) == 5 and p3[4]["order_num"] == 5

    # Escapes % and _ in topic title and returns 503 on library DB failure
    err_db = _FakeDB({}, errors={"topics": RuntimeError("db down")})
    with patch.object(questions_router, "supabase_admin", err_db):
        with pytest.raises(HTTPException) as exc:
            questions_router._load_mock_from_library(
                _mock_exam(speaking_topic_set={"part2": "100%_real"}), "", 2, "s2"
            )
    assert exc.value.status_code == 503
    assert err_db.log[0][2] == [("title", r"100\%\_real")]


def test_sitting_speaking_resume_summary_active_and_expired():
    active_p1 = {
        "id": "s-p1-active",
        "user_id": "u-1",
        "sitting_id": "sit-1",
        "mode": "test_full",
        "part": 1,
        "status": "in_progress",
        "started_at": _iso(-1),
        "resume_expires_at": _iso(23),
        "full_test_attempt_id": "att-1",
    }
    db_active = _FakeDB({"sessions": [active_p1]})
    with patch.object(svc, "supabase_admin", db_active):
        out = svc.sitting_speaking_resume_summary("sit-1", "u-1", now=NOW)
    assert out == {"has_in_progress": True, "expired_restart": False, "session_id": "s-p1-active"}

    expired_p1 = dict(active_p1, id="s-p1-exp", started_at=_iso(-25), resume_expires_at=_iso(-1))
    db_exp = _FakeDB({"sessions": [expired_p1]})
    with patch.object(svc, "supabase_admin", db_exp):
        out_exp = svc.sitting_speaking_resume_summary("sit-1", "u-1", now=NOW)
    assert out_exp == {"has_in_progress": False, "expired_restart": True, "session_id": None}


def test_expired_sibling_part_expires_attempt_for_both_summary_and_create():
    real_now = datetime.now(timezone.utc)
    def _rel(hours: float) -> str:
        return (real_now + timedelta(hours=hours)).isoformat()

    active_p1 = {
        "id": "s-p1",
        "user_id": "u-1",
        "sitting_id": "sit-1",
        "mode": "test_full",
        "part": 1,
        "status": "in_progress",
        "started_at": _rel(-1),
        "resume_expires_at": _rel(23),
        "full_test_attempt_id": "att-1",
    }
    expired_p2 = {
        "id": "s-p2-exp",
        "user_id": "u-1",
        "sitting_id": "sit-1",
        "mode": "test_full",
        "part": 2,
        "status": "in_progress",
        "started_at": _rel(-25),
        "resume_expires_at": _rel(-1),
        "full_test_attempt_id": "att-1",
    }
    fake_db = _FakeDB({"sessions": [active_p1, expired_p2]})
    with patch.object(svc, "supabase_admin", fake_db):
        state = svc.find_mock_speaking_part1_state("sit-1", "u-1", now=real_now)
        summary = svc.sitting_speaking_resume_summary("sit-1", "u-1", now=real_now)
    assert state["active_part1"] is None
    assert state["expired_count"] == 1
    assert state["had_expired_speaking"] is True
    assert summary == {"has_in_progress": False, "expired_restart": True, "session_id": None}

    with patch.object(svc, "supabase_admin", fake_db), \
         patch.object(svc, "validate_sitting_for_speaking", return_value={"id": "sit-1", "mock_exam_id": "ex-1"}), \
         patch.object(svc, "get_published_exam_by_id", return_value=_mock_exam()), \
         patch.object(settings, "SUPABASE_SERVICE_KEY", "srv-secret"):
        prep = sessions_router._prepare_mock_speaking_create_sync("u-1", "sit-1", 1)
        assert prep["active_part1"] is None
        assert prep["mock_session_id"] == svc.deterministic_mock_speaking_session_id("sit-1", "u-1", 1)


def test_completed_part1_is_not_counted_as_expired():
    completed_p1 = {
        "id": "s-p1-done",
        "user_id": "u-1",
        "sitting_id": "sit-1",
        "mode": "test_full",
        "part": 1,
        "status": "completed",
        "started_at": _iso(-30),
        "resume_expires_at": _iso(-6),
        "full_test_attempt_id": "att-done",
    }
    fake_db = _FakeDB({"sessions": [completed_p1]})
    with patch.object(svc, "supabase_admin", fake_db):
        state = svc.find_mock_speaking_part1_state("sit-1", "u-1", now=NOW)
        summary = svc.sitting_speaking_resume_summary("sit-1", "u-1", now=NOW)
    assert state == {
        "active_part1": None,
        "expired_count": 0,
        "had_expired_speaking": False,
        "already_submitted": False,
        "submitted_session_ids": [],
    }
    assert summary == {"has_in_progress": False, "expired_restart": False, "session_id": None}


def test_submitted_and_analysis_failed_not_expired_and_3part_reconciles_and_blocks_create():
    # Single submitted / analysis_failed Part 1 is never counted as expired.
    for st in ("submitted", "analysis_failed"):
        row = {
            "id": f"s-p1-{st}",
            "user_id": "u-1",
            "sitting_id": "sit-1",
            "mode": "test_full",
            "part": 1,
            "status": st,
            "started_at": _iso(-30),
            "resume_expires_at": _iso(-6),
            "full_test_attempt_id": f"att-{st}",
        }
        with patch.object(svc, "supabase_admin", _FakeDB({"sessions": [row]})):
            state = svc.find_mock_speaking_part1_state("sit-1", "u-1", now=NOW)
            summary = svc.sitting_speaking_resume_summary("sit-1", "u-1", now=NOW)
        assert state["expired_count"] == 0
        assert state["had_expired_speaking"] is False
        assert state["already_submitted"] is False
        assert summary["expired_restart"] is False

    # Full 3-part submitted attempt (mixed submitted / completed / analysis_failed).
    parts = [
        {
            "id": "s-p1", "user_id": "u-1", "sitting_id": "sit-1", "mode": "test_full",
            "part": 1, "status": "submitted", "started_at": _iso(-30),
            "resume_expires_at": _iso(-6), "full_test_attempt_id": "att-full",
        },
        {
            "id": "s-p2", "user_id": "u-1", "sitting_id": "sit-1", "mode": "test_full",
            "part": 2, "status": "completed", "started_at": _iso(-29),
            "resume_expires_at": _iso(-5), "full_test_attempt_id": "att-full",
        },
        {
            "id": "s-p3", "user_id": "u-1", "sitting_id": "sit-1", "mode": "test_full",
            "part": 3, "status": "analysis_failed", "started_at": _iso(-28),
            "resume_expires_at": _iso(-4), "full_test_attempt_id": "att-full",
        },
    ]
    fake_db = _FakeDB({"sessions": parts})
    rec_calls: list[tuple] = []

    def _fake_record(sitting_id, user_id, session_ids):
        rec_calls.append((sitting_id, user_id, list(session_ids)))
        return {"id": sitting_id}

    with patch.object(svc, "supabase_admin", fake_db), \
         patch.object(svc, "record_speaking", side_effect=_fake_record):
        state = svc.find_mock_speaking_part1_state("sit-1", "u-1", now=NOW)
        assert state["already_submitted"] is True
        assert state["submitted_session_ids"] == ["s-p1", "s-p2", "s-p3"]
        assert state["expired_count"] == 0
        assert state["had_expired_speaking"] is False

        summary = svc.sitting_speaking_resume_summary("sit-1", "u-1", now=NOW)
        assert summary == {
            "has_in_progress": False,
            "expired_restart": False,
            "session_id": None,
            "already_submitted": True,
            "submitted_session_ids": ["s-p1", "s-p2", "s-p3"],
        }
    assert rec_calls == [("sit-1", "u-1", ["s-p1", "s-p2", "s-p3"])]

    # POST /sessions also reconciles and refuses with HTTP 409.
    rec_calls.clear()
    req = sessions_router.CreateSessionBody(
        mode="test_full", part=1, topic="Work", sitting_id="sit-1",
    )
    with patch.object(sessions_router, "get_supabase_user", new=AsyncMock(return_value={"id": "u-1"})), \
         patch.object(sessions_router, "_require_active", return_value=None), \
         patch.object(sessions_router, "bind_owned_attempt"), \
         patch.object(svc, "supabase_admin", fake_db), \
         patch.object(svc, "validate_sitting_for_speaking", return_value={"id": "sit-1", "mock_exam_id": "ex-1"}), \
         patch.object(svc, "get_published_exam_by_id", return_value=_mock_exam()), \
         patch.object(svc, "record_speaking", side_effect=_fake_record):
        with pytest.raises(HTTPException) as exc:
            asyncio.run(sessions_router.create_session(req, authorization="Bearer tok"))
    assert exc.value.status_code == 409
    assert rec_calls == [("sit-1", "u-1", ["s-p1", "s-p2", "s-p3"])]


@pytest.mark.parametrize(
    "topic_set, expected",
    [({"part1": ["Work", "Travel", "Food"]}, "Work"), ({}, None)],
)
def test_part2_missing_topic_uses_part1_topic_and_never_sends_general(topic_set, expected):
    exam_no_p2 = _mock_exam(speaking_topic_set=topic_set)
    with patch.object(svc, "supabase_admin", _FakeDB({"sessions": []})), \
         patch.object(svc, "validate_sitting_for_speaking", return_value={"id": "sit-1", "mock_exam_id": "ex-1"}), \
         patch.object(svc, "get_published_exam_by_id", return_value=exam_no_p2):
        def _create():
            return sessions_router._prepare_mock_speaking_create_sync(
                "u-1", "sit-1", 2, requested_topic="General",
            )
        if expected is None:
            with pytest.raises(svc.SittingConflictError, match="Part 2"):
                _create()
        else:
            assert _create()["server_topic"] == expected


def test_missing_snapshot_logs_exam_id_and_part(caplog):
    exam_empty = _mock_exam(id="exam-xyz", speaking_topic_set={"part1": ["Work", "Travel", "Food"]})
    with patch.object(svc, "get_sitting", return_value={"id": "sit-1", "mock_exam_id": "exam-xyz"}), \
         patch.object(svc, "get_published_exam_by_id", return_value=exam_empty), \
         patch.object(questions_router, "_load_mock_from_library", return_value=[]):
        with caplog.at_level("WARNING", logger=questions_router.logger.name):
            out = questions_router._resolve_and_insert_mock_questions_sync("sit-1", "Work|||Travel|||Food", 1, "s-1")
    assert out is None
    assert any("exam_id=exam-xyz" in rec.message and "part=1" in rec.message for rec in caplog.records)


def test_empty_hmac_secret_fails_closed():
    with patch.object(settings, "SUPABASE_SERVICE_KEY", "   "):
        with pytest.raises(RuntimeError, match="mock_speaking_session_secret_missing"):
            svc.deterministic_mock_speaking_session_id("sit-1", "u-1", 0)

    req = sessions_router.CreateSessionBody(
        mode="test_full", part=1, topic="Work", sitting_id="sit-1",
    )
    with patch.object(sessions_router, "get_supabase_user", new=AsyncMock(return_value={"id": "u-1"})), \
         patch.object(sessions_router, "_require_active", return_value=None), \
         patch.object(sessions_router, "bind_owned_attempt"), \
         patch.object(sessions_router, "_prepare_mock_speaking_create_sync",
                      side_effect=RuntimeError("mock_speaking_session_secret_missing")):
        with pytest.raises(HTTPException) as exc:
            asyncio.run(sessions_router.create_session(req, authorization="Bearer tok"))
    assert exc.value.status_code == 503


def _submitted_parts():
    return [
        {
            "id": f"s-p{part}", "user_id": "u-1", "sitting_id": "sit-1", "mode": "test_full",
            "part": part, "status": "submitted", "started_at": _iso(-30 + part),
            "resume_expires_at": _iso(-6), "full_test_attempt_id": "att-full",
        }
        for part in (1, 2, 3)
    ]


def _state_patches(db):
    from routers import mock_exams as mock_exams_router

    return (
        patch.object(svc, "supabase_admin", db),
        patch.object(svc, "get_published_exam_by_id", return_value=_mock_exam()),
        patch.object(svc, "_reconcile_terminal", side_effect=svc.get_sitting),
        patch.object(mock_exams_router, "attach_signed_image_urls"),
        mock_exams_router,
    )


def test_state_shows_submitted_speaking_in_the_same_response():
    db = _FakeDB({
        "sessions": _submitted_parts(),
        "responses": [{"id": f"r{p}", "session_id": f"s-p{p}"} for p in (1, 2, 3)],
        "mock_exam_sittings": [_mock_sitting()],
    })
    a, b, c, d, router = _state_patches(db)
    with a, b, c, d:
        state = router._sitting_state_sync("sit-1", "u-1")
    assert state["speaking_resume"]["already_submitted"] is True
    assert state["sitting"]["speaking_completed_at"]
    assert state["sitting"]["speaking_session_ids"] == ["s-p1", "s-p2", "s-p3"]


def test_state_does_not_claim_submitted_when_recording_fails():
    # No responses: record_speaking refuses, so the canonical row is unchanged.
    db = _FakeDB({
        "sessions": _submitted_parts(),
        "responses": [],
        "mock_exam_sittings": [_mock_sitting()],
    })
    a, b, c, d, router = _state_patches(db)
    with a, b, c, d:
        state = router._sitting_state_sync("sit-1", "u-1")
    assert state["sitting"]["speaking_completed_at"] is None


def _save_custom(session_row):
    questions = []
    db = _FakeDB({"sessions": [session_row], "questions": questions})
    body = questions_router._CustomQBody(questions=["Do you like tea?"])
    with patch.object(questions_router, "get_supabase_user", new=AsyncMock(return_value={"id": "u-1"})), \
         patch.object(questions_router, "require_resume_active"), \
         patch.object(questions_router, "require_speaking_entitlement"), \
         patch.object(questions_router, "supabase_admin", db):
        return db, asyncio.run(
            questions_router.save_custom_questions("s-p1", body, authorization="Bearer tok")
        )


def _custom_session(sitting_id):
    return {
        "id": "s-p1", "user_id": "u-1", "part": 1, "mode": "test_full",
        "status": "in_progress", "class_assignment_item_id": None, "sitting_id": sitting_id,
    }


def test_custom_questions_refused_for_a_mock_exam_session():
    with pytest.raises(HTTPException) as exc:
        _save_custom(_custom_session("sit-1"))
    assert exc.value.status_code == 403


def test_custom_questions_still_saved_outside_a_mock_exam():
    _, saved = _save_custom(_custom_session(None))
    assert [q["question_text"] for q in saved] == ["Do you like tea?"]
