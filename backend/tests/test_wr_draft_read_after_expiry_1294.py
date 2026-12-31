"""1294 PR 1 · WR-DRAFT-READ-AFTER-EXPIRY-1 (D-1701).

Covers all 12 route scenarios from ``1294.md`` plus the unified 409 message
when re-opening a withdrawn / exam-only prompt with or without a saved draft.
"""

from __future__ import annotations

import json
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).parent.parent))

import main
from routers import writing_student as ws_router
from services import writing_self_practice as wsp


_NOW = datetime(2026, 12, 28, 12, 0, 0, tzinfo=timezone.utc)
_HEADERS = {"Authorization": "Bearer fake-token"}
_WITHDRAWN_MSG = "Đề này hiện không còn mở để tự luyện."
_DRAFT_NOTE = "Chữ bạn đã viết còn ở trang Bài viết của tôi, bạn sao chép ra được."


class _Resp:
    def __init__(self, data):
        self.data = data


class _Query:
    def __init__(self, db: _FakeDB, table: str):
        self.db = db
        self.table = table
        self.filters: list[tuple[str, str, object]] = []
        self.orders: list[tuple[str, bool]] = []
        self.range_bounds: tuple[int, int] | None = None
        self.limit_n: int | None = None

    def select(self, *_args):
        return self

    def eq(self, col: str, val: object):
        self.filters.append(("eq", col, val))
        return self

    def in_(self, col: str, values):
        self.filters.append(("in", col, set(values)))
        return self

    def order(self, col: str, desc: bool = False):
        self.orders.append((col, desc))
        return self

    def range(self, start: int, end: int):
        self.range_bounds = (start, end)
        return self

    def limit(self, n: int):
        self.limit_n = n
        return self

    def execute(self):
        if self.table in self.db.fail_tables:
            raise RuntimeError(f"{self.table} down")
        rows = [dict(r) for r in self.db.tables.get(self.table, [])]
        for op, col, val in self.filters:
            if op == "eq":
                rows = [r for r in rows if r.get(col) == val]
            elif op == "in":
                rows = [r for r in rows if r.get(col) in val]
        for col, desc in reversed(self.orders):
            rows.sort(key=lambda r: str(r.get(col) or ""), reverse=desc)
        if self.range_bounds is not None:
            start, end = self.range_bounds
            rows = rows[start:end + 1]
        if self.limit_n is not None:
            rows = rows[: self.limit_n]
        return _Resp(rows)


class _FakeDB:
    def __init__(
        self,
        *,
        sessions: list[dict] | None = None,
        prompts: list[dict] | None = None,
        students: list[dict] | None = None,
        fail_tables: set[str] | None = None,
    ):
        self.tables = {
            "writing_self_practice_sessions": sessions or [],
            "writing_prompts": prompts or [],
            "students": students or [],
        }
        self.fail_tables = fail_tables or set()

    def table(self, name: str):
        return _Query(self, name)


def _prompt(pid: str, *, title: str, prompt_text: str = "SECRET_PROMPT_BODY", is_active: bool = True, exam_only: bool = False, task_type: str = "task2") -> dict:
    return {
        "id": pid,
        "title": title,
        "prompt_text": prompt_text,
        "is_active": is_active,
        "exam_only": exam_only,
        "task_type": task_type,
    }


def _sess(
    sid: str,
    pid: str,
    *,
    student_id: str = "st-1",
    status: str = "in_progress",
    draft_text: str = "My draft essay text.",
    word_count: int = 4,
    updated_at: str | None = None,
    submit_lease_expires_at: str | None = None,
) -> dict:
    return {
        "id": sid,
        "student_id": student_id,
        "user_id": "u-1",
        "prompt_id": pid,
        "status": status,
        "draft_text": draft_text,
        "word_count": word_count,
        "updated_at": updated_at or _NOW.isoformat(),
        "submit_lease_expires_at": submit_lease_expires_at,
    }


def _wire(
    monkeypatch,
    db: _FakeDB,
    *,
    enabled: bool = True,
    perms: tuple[list[str], bool] = (["writing"], False),
    student: dict | None = None,
    account_error: Exception | None = None,
    window_closed: bool = False,
):
    monkeypatch.setattr(wsp, "supabase_admin", db)
    monkeypatch.setattr(wsp, "is_enabled", lambda: enabled)
    monkeypatch.setattr(
        wsp,
        "get_user_access_code_permissions_with_status",
        lambda _uid: perms,
    )
    monkeypatch.setattr(
        wsp,
        "fetch_linked_student",
        lambda *_a, **_k: student if student is not None else (
            None if any(r.get("archived_at") for r in db.tables["students"]) else {"id": "st-1", "user_id": "u-1"}
        ),
    )

    def _ensure_active(_uid):
        if account_error is not None:
            raise account_error

    monkeypatch.setattr(wsp.activation_gate, "ensure_account_active", _ensure_active)
    monkeypatch.setattr(
        ws_router,
        "get_supabase_user",
        AsyncMock(return_value={"id": "u-1", "email": "learner@example.com"}),
    )
    monkeypatch.setattr(ws_router, "_content_window_closed", AsyncMock(return_value=window_closed))
    return TestClient(main.app)


def test_inactive_and_exam_only_prompts_hide_title_and_body(monkeypatch):
    db = _FakeDB(
        prompts=[
            _prompt("p-off", title="HIDDEN_OFF_TITLE", prompt_text="SECRET_OFF", is_active=False),
            _prompt("p-exam", title="HIDDEN_EXAM_TITLE", prompt_text="SECRET_EXAM", exam_only=True),
        ],
        sessions=[
            _sess("s-off", "p-off", updated_at=(_NOW - timedelta(minutes=1)).isoformat()),
            _sess("s-exam", "p-exam", updated_at=(_NOW - timedelta(minutes=2)).isoformat()),
        ],
    )
    res = _wire(monkeypatch, db).get("/api/writing/self-practice/unfinished-drafts", headers=_HEADERS)
    assert res.status_code == 200, res.text
    raw = res.text
    assert "SECRET_OFF" not in raw and "SECRET_EXAM" not in raw
    assert "HIDDEN_OFF_TITLE" not in raw and "HIDDEN_EXAM_TITLE" not in raw
    drafts = res.json()["drafts"]
    assert [(d["session_id"], d["reason"], d["prompt_title"]) for d in drafts] == [
        ("s-off", "prompt_withdrawn", None),
        ("s-exam", "prompt_withdrawn", None),
    ]


def test_access_ended_with_open_and_withdrawn_prompts(monkeypatch):
    db = _FakeDB(
        prompts=[
            _prompt("p-open", title="Open Title", prompt_text="SECRET_OPEN"),
            _prompt("p-off", title="HIDDEN_OFF_TITLE", prompt_text="SECRET_OFF", is_active=False),
        ],
        sessions=[
            _sess("s-open", "p-open", updated_at=_NOW.isoformat()),
            _sess("s-off", "p-off", updated_at=(_NOW - timedelta(minutes=5)).isoformat()),
        ],
    )
    res = _wire(monkeypatch, db, perms=([], False)).get("/api/writing/self-practice/unfinished-drafts", headers=_HEADERS)
    assert res.status_code == 200
    assert "SECRET_OPEN" not in res.text and "SECRET_OFF" not in res.text and "HIDDEN_OFF_TITLE" not in res.text
    assert [(d["session_id"], d["reason"], d["prompt_title"]) for d in res.json()["drafts"]] == [
        ("s-open", "access_ended", "Open Title"),
        ("s-off", "access_ended", None),
    ]


def test_open_prompt_with_access_empty_draft_and_other_user_excluded(monkeypatch):
    db = _FakeDB(
        prompts=[
            _prompt("p-open", title="Open Title"),
            _prompt("p-off", title="HIDDEN", is_active=False),
        ],
        sessions=[
            _sess("s-resumable", "p-open"),
            _sess("s-empty", "p-off", draft_text="   \n "),
            _sess("s-other", "p-off", student_id="st-2"),
        ],
    )
    res = _wire(monkeypatch, db).get("/api/writing/self-practice/unfinished-drafts", headers=_HEADERS)
    assert res.status_code == 200
    assert res.json() == {"drafts": []}


def test_submitting_lease_filtering(monkeypatch):
    now = datetime.now(timezone.utc)
    db = _FakeDB(
        prompts=[_prompt("p-off", title="HIDDEN", is_active=False)],
        sessions=[
            _sess("s-active-lease", "p-off", status="submitting", submit_lease_expires_at=(now + timedelta(minutes=5)).isoformat()),
            _sess("s-expired-lease", "p-off", status="submitting", submit_lease_expires_at=(now - timedelta(minutes=5)).isoformat(), updated_at=(now - timedelta(minutes=1)).isoformat()),
            _sess("s-null-lease", "p-off", status="submitting", submit_lease_expires_at=None, updated_at=(now - timedelta(minutes=2)).isoformat()),
        ],
    )
    res = _wire(monkeypatch, db).get("/api/writing/self-practice/unfinished-drafts", headers=_HEADERS)
    assert res.status_code == 200
    assert [d["session_id"] for d in res.json()["drafts"]] == ["s-expired-lease", "s-null-lease"]


def test_filters_before_slicing_20_newest(monkeypatch):
    prompts = [_prompt("p-open", title="Open Title"), _prompt("p-off", title="HIDDEN", is_active=False)]
    sessions = [
        _sess(f"s-open-{i:02d}", "p-open", updated_at=(_NOW - timedelta(minutes=i)).isoformat())
        for i in range(25)
    ] + [
        _sess("s-old-withdrawn", "p-off", updated_at=(_NOW - timedelta(hours=5)).isoformat())
    ]
    db = _FakeDB(prompts=prompts, sessions=sessions)
    res = _wire(monkeypatch, db).get("/api/writing/self-practice/unfinished-drafts", headers=_HEADERS)
    assert res.status_code == 200
    assert [d["session_id"] for d in res.json()["drafts"]] == ["s-old-withdrawn"]


def test_permission_or_prompt_read_failure_returns_503(monkeypatch):
    db = _FakeDB(
        prompts=[_prompt("p-open", title="Open Title")],
        sessions=[_sess("s-1", "p-open")],
    )
    res_perm = _wire(monkeypatch, db, perms=([], True)).get("/api/writing/self-practice/unfinished-drafts", headers=_HEADERS)
    assert res_perm.status_code == 503

    db_fail = _FakeDB(
        prompts=[],
        sessions=[_sess("s-1", "p-open")],
        fail_tables={"writing_prompts"},
    )
    res_prompt = _wire(monkeypatch, db_fail).get("/api/writing/self-practice/unfinished-drafts", headers=_HEADERS)
    assert res_prompt.status_code == 503


def test_archived_student_and_locked_account_blocked_403(monkeypatch):
    db_arch = _FakeDB(students=[{"id": "st-1", "user_id": "u-1", "archived_at": _NOW.isoformat()}])
    res_arch = _wire(monkeypatch, db_arch).get("/api/writing/self-practice/unfinished-drafts", headers=_HEADERS)
    assert res_arch.status_code == 403
    assert res_arch.json()["detail"]["error_code"] == "student_archived"

    db_ok = _FakeDB()
    res_locked = _wire(
        monkeypatch,
        db_ok,
        account_error=HTTPException(403, {"error_code": "account_locked", "message": "Locked"}),
    ).get("/api/writing/self-practice/unfinished-drafts", headers=_HEADERS)
    assert res_locked.status_code == 403


def test_closed_window_and_disabled_flag_return_empty(monkeypatch):
    db = _FakeDB(
        prompts=[_prompt("p-off", title="HIDDEN", is_active=False)],
        sessions=[_sess("s-1", "p-off")],
    )
    assert _wire(monkeypatch, db, window_closed=True).get("/api/writing/self-practice/unfinished-drafts", headers=_HEADERS).json() == {"drafts": []}
    assert _wire(monkeypatch, db, enabled=False).get("/api/writing/self-practice/unfinished-drafts", headers=_HEADERS).json() == {"drafts": []}


def test_regaining_access_removes_open_prompt_draft(monkeypatch):
    db = _FakeDB(
        prompts=[_prompt("p-open", title="Open Title")],
        sessions=[_sess("s-1", "p-open")],
    )
    client_no_perm = _wire(monkeypatch, db, perms=([], False))
    assert len(client_no_perm.get("/api/writing/self-practice/unfinished-drafts", headers=_HEADERS).json()["drafts"]) == 1
    client_with_perm = _wire(monkeypatch, db, perms=(["writing"], False))
    assert client_with_perm.get("/api/writing/self-practice/unfinished-drafts", headers=_HEADERS).json()["drafts"] == []


@pytest.mark.parametrize("prompt_override,expected_code", [
    ({"is_active": False}, "prompt_inactive"),
    ({"exam_only": True}, "prompt_exam_only"),
])
def test_409_message_unified_and_mentions_my_essays_when_draft_exists(monkeypatch, prompt_override, expected_code):
    prompt = _prompt("p-w", title="Withdrawn", **prompt_override)
    db_no_draft = _FakeDB(prompts=[prompt], sessions=[])
    monkeypatch.setattr(wsp, "supabase_admin", db_no_draft)
    with pytest.raises(HTTPException) as exc1:
        wsp._validate_prompt_for_self_practice("p-w", "u@example.com", student_id="st-1")
    assert exc1.value.status_code == 409
    assert exc1.value.detail == {"error_code": expected_code, "message": _WITHDRAWN_MSG}

    db_with_draft = _FakeDB(prompts=[prompt], sessions=[_sess("s-1", "p-w")])
    monkeypatch.setattr(wsp, "supabase_admin", db_with_draft)
    with pytest.raises(HTTPException) as exc2:
        wsp._validate_prompt_for_self_practice("p-w", "u@example.com", student_id="st-1")
    assert exc2.value.status_code == 409
    assert exc2.value.detail == {"error_code": expected_code, "message": f"{_WITHDRAWN_MSG} {_DRAFT_NOTE}"}
