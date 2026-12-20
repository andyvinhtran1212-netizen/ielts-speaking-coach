"""READING-DIAGNOSTIC-SEALED-MOCK-1 (D-372, backlog 352): `GET /api/reading/diagnostic`.

The "Điểm yếu qua nhiều lượt" block reads self-practice only, and an explicit
``?attempt_id=`` of a mock attempt whose sitting is still sealed answers the
review route's 403. Behaviour through the route with a fake that really
applies ``.eq`` / ``.is_`` (TESTPOLICY-0057).
"""

from __future__ import annotations

import asyncio
import json
from copy import deepcopy
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

from routers import reading_student as R
from services import mock_exam_service

USER = {"id": "U1", "email": "u@x"}


class _Q:
    def __init__(self, rows):
        self._rows = rows
        self._filters = []
        self._limit = None
        self._order = None

    def select(self, *_a, **_k): return self
    def eq(self, col, val):
        self._filters.append(lambda r, c=col, v=val: r.get(c) == v)
        return self
    def is_(self, col, val):
        assert val == "null", val
        self._filters.append(lambda r, c=col: r.get(c) is None)
        return self
    def in_(self, col, vals):
        vals = set(vals)
        self._filters.append(lambda r, c=col: r.get(c) in vals)
        return self
    def order(self, col, desc=False):
        self._order = (col, desc)
        return self
    def limit(self, n):
        self._limit = n
        return self
    def execute(self):
        rows = [deepcopy(r) for r in self._rows if all(f(r) for f in self._filters)]
        if self._order:
            col, desc = self._order
            rows.sort(key=lambda r: str(r.get(col) or ""), reverse=desc)
        if self._limit is not None:
            rows = rows[: self._limit]
        return type("Res", (), {"data": rows})()


class _DB:
    def __init__(self, attempts):
        self.attempts = attempts

    def table(self, name):
        return _Q(self.attempts if name == "reading_test_attempts" else [])


def _row(aid, submitted_at, score, band, skills, sitting_id=None, user_id="U1"):
    return {"id": aid, "user_id": user_id, "status": "submitted", "submitted_at": submitted_at,
            "score": score, "band_estimate": band, "sitting_id": sitting_id,
            "skill_breakdown": {skill: {"correct": c, "total": t} for skill, (c, t) in skills.items()}}


PRACTICE = _row("practice-1", "2026-12-14T08:00:00Z", 21, 6.5, {"writer_view_TFNG": (5, 10), "main_idea": (8, 10)})
SEALED = _row("mock-sealed", "2026-12-15T08:00:00Z", 37, 8.5, {"inference": (9, 10)},
              sitting_id="sitting-sealed")
RELEASED = _row("mock-released", "2026-12-13T08:00:00Z", 33, 7.5, {"detail": (7, 10)},
                sitting_id="sitting-released")


@pytest.fixture
def env(monkeypatch):
    monkeypatch.setattr(R, "supabase_admin", _DB([PRACTICE, SEALED, RELEASED]))
    monkeypatch.setattr(R, "_require_auth", AsyncMock(return_value=USER))
    monkeypatch.setattr(R, "_is_admin", AsyncMock(return_value=False))
    monkeypatch.setattr(R, "_fetch_l2_skill_exercises", lambda _tags: [])
    monkeypatch.setattr(mock_exam_service, "is_sealed", lambda sid: sid == "sitting-sealed")


def _get(attempt_id=None):
    return asyncio.run(R.get_reading_diagnostic(attempt_id=attempt_id, authorization="Bearer t"))


def test_latest_is_the_practice_attempt_and_no_mock_score_leaks(env):
    body = _get()
    text = json.dumps(body, default=str)
    assert body["latest_attempt"]["attempt_id"] == "practice-1"
    assert body["latest_attempt"]["score"] == 21
    assert body["latest_attempt"]["band_estimate"] == 6.5
    for leaked in ("mock-sealed", "mock-released", "inference", "detail", "8.5", "37"):
        assert leaked not in text, leaked


def test_sealed_mock_attempt_id_is_403_with_the_review_wording(env):
    with pytest.raises(HTTPException) as exc:
        _get("mock-sealed")
    assert exc.value.status_code == 403
    assert exc.value.detail == "Kết quả đang chờ giám khảo duyệt — chưa thể xem chữa bài."


def test_released_mock_attempt_id_is_readable(env):
    body = _get("mock-released")
    assert body["latest_attempt"]["attempt_id"] == "mock-released"
    assert body["latest_attempt"]["band_estimate"] == 7.5


def test_sealed_mock_is_403_even_when_it_is_the_only_attempt(monkeypatch, env):
    monkeypatch.setattr(R, "supabase_admin", _DB([SEALED]))
    with pytest.raises(HTTPException) as exc:
        _get("mock-sealed")
    assert exc.value.status_code == 403
    text = json.dumps(_get(), default=str)
    assert "mock-sealed" not in text and "8.5" not in text


def test_admin_owner_may_read_their_own_sealed_attempt(monkeypatch, env):
    monkeypatch.setattr(R, "_is_admin", AsyncMock(return_value=True))
    assert _get("mock-sealed")["latest_attempt"]["attempt_id"] == "mock-sealed"


def test_practice_attempt_id_is_unchanged(env):
    body = _get("practice-1")
    assert body["latest_attempt"]["attempt_id"] == "practice-1"
    assert body["latest_attempt"]["score"] == 21


def test_released_mock_shows_its_detail_but_never_joins_the_practice_history(monkeypatch, env):
    """A skill shared by practice and the released mock: the mock supplies the
    current view; aggregate and trend stay self-practice only."""
    older_practice = _row("practice-0", "2026-12-10T08:00:00Z", 18, 6.0, {"detail": (4, 10)})
    practice = _row("practice-1", "2026-12-14T08:00:00Z", 21, 6.5, {"detail": (6, 10)})
    released = _row("mock-released", "2026-12-15T08:00:00Z", 33, 7.5, {"detail": (10, 10)},
                    sitting_id="sitting-released")
    monkeypatch.setattr(R, "supabase_admin", _DB([older_practice, practice, released]))

    body = _get("mock-released")
    assert body["latest_attempt"]["attempt_id"] == "mock-released"
    assert body["attempts_considered"] == 2
    detail = next(s for s in body["skills"] if s["skill_tag"] == "detail")
    assert detail["current"] == {"correct": 10, "total": 10, "accuracy_pct": 100}
    assert detail["aggregate"] == {"correct": 10, "total": 20, "accuracy_pct": 50}
    assert detail["trend"]["attempts_seen"] == 2
    assert detail["trend"]["previous_accuracy_pct"] == 40

    # The default view is unchanged by the mock's existence.
    default = _get()
    assert default["latest_attempt"]["attempt_id"] == "practice-1"
    assert next(s for s in default["skills"] if s["skill_tag"] == "detail")["aggregate"]["total"] == 20


def test_released_mock_as_the_only_attempt_has_an_empty_practice_history(monkeypatch, env):
    monkeypatch.setattr(R, "supabase_admin", _DB([RELEASED]))
    body = _get("mock-released")
    assert body["latest_attempt"]["attempt_id"] == "mock-released"
    assert body["attempts_considered"] == 0
    detail = body["skills"][0]
    assert detail["aggregate"]["total"] == 0 and detail["trend"]["attempts_seen"] == 0
