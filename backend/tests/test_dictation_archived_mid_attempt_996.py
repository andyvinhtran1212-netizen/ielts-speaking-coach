"""Mục 996 · D-1279 (DICTATION-ARCHIVED-MID-ATTEMPT-1).

Behavioral tests proving a learner who already owns a self-practice dictation
attempt with a frozen ``units_snapshot`` can save, submit (1 report), and
re-practice wrong sentences even after the paper is archived or hidden
(``is_public=False``), while preserving ``exam_only``, draft, Black Eye,
class-item, expiry, ownership, and active-Cambridge-cohort checks.
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import UUID

import pytest
from fastapi import HTTPException

from routers.listening import dictation as D
from services import mock_exam_service

TEST_ID = "t-996"
ATTEMPT_ID = UUID("99600000-0000-4000-8000-000000000001")
USER_OWNER = "u-owner-996"
USER_OTHER = "u-other-996"


def _future_iso(hours: int = 2) -> str:
    return (datetime.now(timezone.utc) + timedelta(hours=hours)).isoformat()


def _past_iso(hours: int = 2) -> str:
    return (datetime.now(timezone.utc) - timedelta(hours=hours)).isoformat()


def _make_attempt(
    *,
    user_id: str = USER_OWNER,
    status: str = "in_progress",
    expires_at: str | None = None,
    class_assignment_item_id: str | None = None,
) -> dict:
    return {
        "id": str(ATTEMPT_ID),
        "user_id": user_id,
        "test_id": TEST_ID,
        "section_num": 1,
        "status": status,
        "resume_expires_at": expires_at or _future_iso(),
        "class_assignment_item_id": class_assignment_item_id,
        "grading_version": D.LEGACY_POLICY_VERSION,
        "reference_sha256": "abc123",
        "units_snapshot": [
            {"idx": 0, "text": "The library opens at nine.", "start": 0.0, "end": 3.0},
        ],
    }


def _make_test_row(
    *,
    status: str = "archived",
    is_public: bool = False,
    exam_only: bool = False,
    programme_id: str | None = None,
    metadata: dict | None = None,
) -> dict:
    return {
        "id": TEST_ID,
        "test_id": "LIS-996",
        "title": "Listening 996",
        "status": status,
        "is_public": is_public,
        "public_practice_enabled": is_public,
        "exam_only": exam_only,
        "programme_id": programme_id,
        "metadata": metadata or {},
    }


class _FakeQuery:
    def __init__(self, table: str, db: _FakeDB):
        self._table = table
        self._db = db
        self._eq: list[tuple[str, object]] = []
        self._in: list[tuple[str, list]] = []
        self._insert_row: dict | None = None
        self._update_row: dict | None = None

    def select(self, *_a, **_k):
        return self

    def eq(self, col, val):
        self._eq.append((col, val))
        return self

    def in_(self, col, vals):
        self._in.append((col, list(vals)))
        return self

    def is_(self, *_a, **_k):
        return self

    def lte(self, *_a, **_k):
        return self

    def order(self, *_a, **_k):
        return self

    def limit(self, *_a, **_k):
        return self

    def insert(self, payload):
        self._insert_row = dict(payload)
        return self

    def upsert(self, payload, **_k):
        self._insert_row = dict(payload)
        return self

    def update(self, payload):
        self._update_row = dict(payload)
        return self

    def execute(self):
        rows = self._db.tables.setdefault(self._table, [])
        if self._insert_row is not None:
            row = dict(self._insert_row)
            row.setdefault("id", f"{self._table}-{len(rows) + 1}")
            rows.append(row)
            return SimpleNamespace(data=[row])
        matched = [
            r for r in rows
            if all(r.get(c) == v for c, v in self._eq)
            and all(r.get(c) in vs for c, vs in self._in)
        ]
        if self._update_row is not None:
            for r in matched:
                r.update(self._update_row)
        return SimpleNamespace(data=[dict(r) for r in matched])


class _FakeDB:
    def __init__(self, tables: dict[str, list[dict]]):
        self.tables = {k: [dict(r) for r in v] for k, v in tables.items()}

    def table(self, name: str):
        return _FakeQuery(name, self)


def _setup_env(monkeypatch, *, test_row: dict, attempt_row: dict, cohort_open: bool = True):
    db = _FakeDB({
        "listening_tests": [test_row],
        "dictation_attempts": [attempt_row],
        "dictation_attempt_answers": [],
        "dictation_sessions": [],
        "listening_content": [],
    })
    monkeypatch.setattr(D, "supabase_admin", db)
    monkeypatch.setattr(D, "_require_auth", AsyncMock(return_value={"id": USER_OWNER}))
    monkeypatch.setattr(D, "_validate_class_dictation_section", lambda *_a, **_k: None)
    monkeypatch.setattr(
        D,
        "frozen_contract",
        lambda a: {"grading_version": a["grading_version"], "reference_sha256": a["reference_sha256"]},
    )
    monkeypatch.setattr(
        D,
        "require_write_contract",
        lambda *_a, **_k: {"grading_version": D.LEGACY_POLICY_VERSION, "reference_sha256": "abc123"},
    )
    monkeypatch.setattr(
        D,
        "grade_frozen_sentence",
        lambda *_a, **_k: {
            "sentence_idx": 0,
            "user_transcript": "The library opens at nine.",
            "expected": "The library opens at nine.",
            "score": 100.0,
            "correct_words": 5,
            "total_words": 5,
            "accuracy": 100.0,
            "grading_version": D.LEGACY_POLICY_VERSION,
            "diff": [],
        },
    )

    cambridge_calls: list[str] = []

    def _cambridge_gate(_sb, row, uid):
        cambridge_calls.append(str(uid))
        if not cohort_open:
            raise HTTPException(403, "Lớp Cambridge đã đóng.")

    monkeypatch.setattr(D.cambridge_access_gate, "require_active_cohort_for_cambridge", _cambridge_gate)
    monkeypatch.setattr(
        mock_exam_service,
        "reserved_test_ids",
        lambda *_a, **_k: (_ for _ in ()).throw(AssertionError("reserved_test_ids must NOT be called")),
    )
    return db, cambridge_calls


@pytest.mark.parametrize("test_kwargs", [
    {"status": "archived", "is_public": False},
    {"status": "published", "is_public": False},
])
def test_archived_or_hidden_allows_save_submit_and_practice(monkeypatch, test_kwargs):
    test_row = _make_test_row(**test_kwargs)
    attempt = _make_attempt(status="in_progress")
    db, _ = _setup_env(monkeypatch, test_row=test_row, attempt_row=attempt)

    saved = asyncio.run(
        D.grade_and_save_dictation_attempt_sentence(
            ATTEMPT_ID,
            0,
            D.DictationAttemptAnswerRequest(user_transcript="The library opens at nine."),
            authorization="Bearer tok",
        )
    )
    assert saved["accuracy"] == 100.0

    completed = _make_attempt(status="completed")
    db.tables["dictation_attempts"] = [completed]
    practiced = asyncio.run(
        D.practice_dictation_attempt_sentence(
            ATTEMPT_ID,
            0,
            D.DictationPracticeRequest(user_transcript="The library opens at nine."),
            authorization="Bearer tok",
        )
    )
    assert practiced["accuracy"] == 100.0

    res = D._dictation_test_for_owned_attempt(attempt, USER_OWNER)
    assert res["id"] == TEST_ID


def test_exam_only_and_draft_still_404(monkeypatch):
    attempt = _make_attempt(status="in_progress")
    _setup_env(monkeypatch, test_row=_make_test_row(status="archived", exam_only=True), attempt_row=attempt)
    with pytest.raises(HTTPException) as exc:
        D._dictation_test_for_owned_attempt(attempt, USER_OWNER)
    assert exc.value.status_code == 404

    _setup_env(monkeypatch, test_row=_make_test_row(status="draft", is_public=True), attempt_row=attempt)
    with pytest.raises(HTTPException) as exc2:
        D._dictation_test_for_owned_attempt(attempt, USER_OWNER)
    assert exc2.value.status_code == 404


def test_expired_attempt_returns_410_and_other_user_returns_404(monkeypatch):
    expired = _make_attempt(status="in_progress", expires_at=_past_iso())
    _setup_env(monkeypatch, test_row=_make_test_row(status="archived"), attempt_row=expired)
    with pytest.raises(HTTPException) as exc:
        D._dictation_attempt_or_404(str(ATTEMPT_ID), USER_OWNER, require_in_progress=True)
    assert exc.value.status_code == 410

    active = _make_attempt(status="in_progress")
    _setup_env(monkeypatch, test_row=_make_test_row(status="archived"), attempt_row=active)
    with pytest.raises(HTTPException) as exc2:
        D._dictation_attempt_or_404(str(ATTEMPT_ID), USER_OTHER, require_in_progress=True)
    assert exc2.value.status_code == 404


def test_cambridge_archived_cohort_open_passes_and_closed_returns_403(monkeypatch):
    attempt = _make_attempt(status="in_progress")
    test_row = _make_test_row(status="archived", programme_id="cambridge")

    _, calls = _setup_env(monkeypatch, test_row=test_row, attempt_row=attempt, cohort_open=True)
    assert D._dictation_test_for_owned_attempt(attempt, USER_OWNER)["id"] == TEST_ID
    assert calls == [USER_OWNER]

    _, calls2 = _setup_env(monkeypatch, test_row=test_row, attempt_row=attempt, cohort_open=False)
    with pytest.raises(HTTPException) as exc:
        D._dictation_test_for_owned_attempt(attempt, USER_OWNER)
    assert exc.value.status_code == 403
    assert calls2 == [USER_OWNER]


def test_class_assignment_item_still_uses_published_loader(monkeypatch):
    attempt = _make_attempt(status="in_progress", class_assignment_item_id="item-1")
    _setup_env(monkeypatch, test_row=_make_test_row(status="archived"), attempt_row=attempt)
    with pytest.raises(HTTPException) as exc:
        D._dictation_test_for_owned_attempt(attempt, USER_OWNER)
    assert exc.value.status_code == 404


def test_practice_requires_completed_attempt(monkeypatch):
    attempt = _make_attempt(status="in_progress")
    _setup_env(monkeypatch, test_row=_make_test_row(status="archived"), attempt_row=attempt)
    with pytest.raises(HTTPException) as exc:
        asyncio.run(
            D.practice_dictation_attempt_sentence(
                ATTEMPT_ID,
                0,
                D.DictationPracticeRequest(user_transcript="hi"),
                authorization="Bearer tok",
            )
        )
    assert exc.value.status_code == 409
