"""Mục 947 (D-1224): READING-PASSWORD-MID-ATTEMPT-1.

When an admin sets a password on a Reading paper mid-attempt, an authenticated
owner with an active, unexpired in-progress attempt must still be able to reload
via GET /api/reading/test/{id} and GET /api/reading/test/{id}/boot without being
prompted for the password, while everyone else (other user, submitted, expired
resume, no attempt) and new-attempt starts still receive 403.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi.testclient import TestClient

_OWNER = {"id": "00000000-0000-0000-0000-000000000001", "email": "owner@example.com"}
_OTHER = {"id": "00000000-0000-0000-0000-000000000002", "email": "other@example.com"}
_AUTH = {"Authorization": "Bearer fake.jwt"}
_PASSWORD = "LOCK-9470"
_TEST_UUID = "11111111-1111-1111-1111-111111111111"
_TEST_SLUG = "R-947-TEST"
_ATTEMPT_ID = "22222222-2222-2222-2222-222222222222"


def _client():
    from main import app
    return TestClient(app, raise_server_exceptions=False)


def _iso(delta_minutes: int) -> str:
    return (datetime.now(timezone.utc) + timedelta(minutes=delta_minutes)).isoformat()


def _paper(*, locked: bool, password: str | None = _PASSWORD) -> dict:
    access = {"locked": locked}
    if locked and password is not None:
        access["password"] = password
    return {
        "id": _TEST_UUID,
        "test_id": _TEST_SLUG,
        "title": "Reading 947 Test",
        "module": "academic",
        "test_type": "full",
        "status": "published",
        "is_public": True,
        "time_limit_minutes": 60,
        "passage_count": 1,
        "total_questions": 1,
        "policy_revision": 0,
        "mock_content_revision": 1,
        "metadata": {"access": access},
    }


def _attempt(
    *,
    user_id: str = _OWNER["id"],
    status: str = "in_progress",
    resume_expires_in_minutes: int = 30,
    paper_revision: int | None = 1,
    sitting_id: str | None = None,
) -> dict:
    return {
        "id": _ATTEMPT_ID,
        "test_id": _TEST_UUID,
        "user_id": user_id,
        "status": status,
        "attempt_purpose": "mock_delivery" if sitting_id else "practice",
        "sitting_id": sitting_id,
        "started_at": _iso(-10),
        "resume_expires_at": _iso(resume_expires_in_minutes),
        "paper_revision": paper_revision,
        "policy_revision": 0,
        "answers": [],
        "renderer_affinity": None,
    }


def _snapshot(paper: dict) -> dict:
    return {
        "skill": "reading",
        "attempt_id": _ATTEMPT_ID,
        "paper_revision": 1,
        "policy_revision": 0,
        "paper_row": paper,
        "source_rows": [
            {
                "id": "p-1",
                "slug": "p-1",
                "title": "Passage 1",
                "body_markdown": "Sample passage body.",
                "passage_order": 1,
                "word_count": 3,
                "estimated_minutes": 20,
                "topic_tags": [],
            }
        ],
        "marking_rows": [
            {
                "id": "q-1",
                "q_num": 1,
                "question_type": "true_false_not_given",
                "prompt": "Sample question?",
                "payload": {"answer": "TRUE", "solution": {"steps": []}},
                "skill_tag": "reading",
                "sub_skill": "tfng",
                "order_num": 1,
                "passage_id": "p-1",
            }
        ],
        "passage_order_by_id": {"p-1": 1},
        "scoring_override_rows": [],
    }


class _Query:
    def __init__(self, rows: list[dict], *, inserts: list[dict] | None = None):
        self._rows = list(rows)
        self._inserts = inserts
        self._filters: list[tuple[str, object]] = []
        self._limit: int | None = None
        self._desc = False
        self._order_col: str | None = None

    def select(self, *a, **k):
        return self

    def eq(self, col: str, val):
        self._filters.append((col, val))
        return self

    def neq(self, col: str, val):
        self._rows = [r for r in self._rows if str(r.get(col)) != str(val)]
        return self

    def in_(self, col: str, vals):
        allowed = {str(v) for v in vals}
        self._rows = [r for r in self._rows if str(r.get(col)) in allowed]
        return self

    def order(self, col: str, desc: bool = False):
        self._order_col = col
        self._desc = desc
        return self

    def limit(self, n: int):
        self._limit = n
        return self

    def insert(self, payload):
        if self._inserts is not None:
            self._inserts.append(payload)
        return self

    def execute(self):
        out = []
        for row in self._rows:
            if all(str(row.get(c)) == str(v) for c, v in self._filters):
                out.append(row)
        if self._order_col:
            out.sort(key=lambda r: r.get(self._order_col) or "", reverse=self._desc)
        if self._limit is not None:
            out = out[: self._limit]
        return MagicMock(data=out)


class _FakeDb:
    """Mimics mig 316 fn_resolve_mock_paper_access for standalone attempts."""

    def __init__(self, paper: dict, attempts: list[dict], *, snapshot: dict | None = None,
                 answers: list[dict] | None = None):
        self.paper = paper
        self.attempts = attempts
        self.inserts: list[dict] = []
        self.tables: dict[str, list[dict]] = {
            "reading_tests": [paper],
            "reading_test_attempts": attempts,
            "reading_attempt_answers": answers or [],
            "mock_attempt_review_flags": [],
            "mock_paper_attempt_snapshots": [snapshot] if snapshot else [],
            "reading_passages": [
                {
                    "id": "p-1",
                    "test_id": paper["id"],
                    "library": "l3_test",
                    "slug": "p-1",
                    "title": "Passage 1",
                    "body_markdown": "Sample passage body.",
                    "passage_order": 1,
                    "word_count": 3,
                    "estimated_minutes": 20,
                    "topic_tags": [],
                }
            ],
            "reading_questions": [
                {
                    "id": "q-1",
                    "passage_id": "p-1",
                    "q_num": 1,
                    "question_type": "true_false_not_given",
                    "prompt": "Sample question?",
                    "payload": {},
                    "skill_tag": "reading",
                    "sub_skill": "tfng",
                    "order_num": 1,
                }
            ],
        }

    def table(self, name: str):
        return _Query(self.tables.get(name, []), inserts=self.inserts if name == "reading_test_attempts" else None)

    def rpc(self, name: str, params: dict):
        if name == "fn_guard_owned_mock_attempt":
            attempt = params["p_attempt"]
            exp = attempt.get("resume_expires_at")
            active = (
                attempt.get("status") == "in_progress"
                and (exp is None or datetime.fromisoformat(exp) > datetime.now(timezone.utc))
            )
            return MagicMock(execute=MagicMock(return_value=MagicMock(data={"allowed": active})))
        assert name == "fn_resolve_mock_paper_access"
        user_id = params.get("p_user_id")
        purpose = params.get("p_purpose")
        allow_admission = bool(params.get("p_allow_admission"))
        now = datetime.now(timezone.utc)
        # Mirror migration 316 lines 146-159: only in_progress, unexpired,
        # standalone attempt owned by caller, and only when NOT allow_admission.
        if user_id and purpose == "delivery" and not allow_admission:
            matching = [
                a for a in self.attempts
                if a.get("user_id") == str(user_id)
                and a.get("test_id") == str(params["p_test_id"])
                and a.get("sitting_id") is None
                and a.get("status") == "in_progress"
                and datetime.fromisoformat(a["resume_expires_at"]) > now
            ]
            if len(matching) == 1:
                a = matching[0]
                return MagicMock(execute=MagicMock(return_value=MagicMock(data={
                    "allowed": True,
                    "attempt_purpose": a.get("attempt_purpose", "practice"),
                    "attempt_id": a["id"],
                    "paper_revision": a.get("paper_revision"),
                    "policy_revision": a.get("policy_revision"),
                })))
        return MagicMock(execute=MagicMock(return_value=MagicMock(data={
            "allowed": True,
            "attempt_purpose": "practice",
            "paper_revision": self.paper.get("mock_content_revision"),
            "policy_revision": self.paper.get("policy_revision"),
        })))


@pytest.mark.parametrize("paper_revision", [1, None])
def test_active_attempt_reloads_locked_paper_without_password(paper_revision):
    paper = _paper(locked=True)
    attempt = _attempt(paper_revision=paper_revision)
    snap = _snapshot(paper) if paper_revision is not None else None
    answers = [{"attempt_id": _ATTEMPT_ID, "q_num": 1, "user_answer": "TRUE", "answered_at": _iso(-1)}]
    db = _FakeDb(paper, [attempt], snapshot=snap, answers=answers)

    with patch("routers.reading_student.get_supabase_user", new=AsyncMock(return_value=_OWNER)), \
         patch("routers.reading_student.supabase_admin", db):
        detail = _client().get(f"/api/reading/test/{_TEST_SLUG}", headers=_AUTH)
        boot = _client().get(f"/api/reading/test/{_TEST_SLUG}/boot", headers=_AUTH)

    assert detail.status_code == 200
    assert "metadata" not in detail.json()
    assert _PASSWORD not in detail.text
    assert detail.json()["locked"] is True

    assert boot.status_code == 200
    body = boot.json()
    assert body["in_progress"]["attempt_id"] == _ATTEMPT_ID
    assert body["in_progress"]["answers"][0]["user_answer"] == "TRUE"
    assert "metadata" not in body["test"]
    assert _PASSWORD not in boot.text


@pytest.mark.parametrize(
    "label,viewer,attempts",
    [
        ("other_user", _OTHER, [_attempt(user_id=_OWNER["id"])]),
        ("submitted_attempt", _OWNER, [_attempt(status="submitted")]),
        ("expired_resume", _OWNER, [_attempt(resume_expires_in_minutes=-5)]),
        ("no_attempt", _OWNER, []),
    ],
)
def test_locked_paper_still_403_without_active_owned_attempt(label, viewer, attempts):
    paper = _paper(locked=True)
    snap = _snapshot(paper) if attempts else None
    db = _FakeDb(paper, attempts, snapshot=snap)

    with patch("routers.reading_student.get_supabase_user", new=AsyncMock(return_value=viewer)), \
         patch("routers.reading_student.supabase_admin", db):
        detail = _client().get(f"/api/reading/test/{_TEST_SLUG}", headers=_AUTH)
        boot = _client().get(f"/api/reading/test/{_TEST_SLUG}/boot", headers=_AUTH)

    assert detail.status_code == 403, label
    assert boot.status_code == 403, label
    assert _PASSWORD not in detail.text
    assert _PASSWORD not in boot.text


def test_start_new_attempt_still_403_without_password_even_with_active_attempt():
    paper = _paper(locked=True)
    attempt = _attempt()
    db = _FakeDb(paper, [attempt], snapshot=_snapshot(paper))

    with patch("routers.reading_student.get_supabase_user", new=AsyncMock(return_value=_OWNER)), \
         patch("routers.reading_student.supabase_admin", db):
        res = _client().post(f"/api/reading/test/{_TEST_SLUG}/attempts", headers=_AUTH)

    assert res.status_code == 403
    assert db.inserts == []
    assert _PASSWORD not in res.text


def test_unlock_still_requires_password():
    paper = _paper(locked=True)
    db = _FakeDb(paper, [_attempt()], snapshot=_snapshot(paper))

    with patch("routers.reading_student.get_supabase_user", new=AsyncMock(return_value=_OWNER)), \
         patch("routers.reading_student.supabase_admin", db):
        bad = _client().post(f"/api/reading/test/{_TEST_SLUG}/unlock", headers=_AUTH, json={"password": "WRONG"})
        missing = _client().post(f"/api/reading/test/{_TEST_SLUG}/unlock", headers=_AUTH, json={})
        good = _client().post(f"/api/reading/test/{_TEST_SLUG}/unlock", headers=_AUTH, json={"password": _PASSWORD})

    assert bad.status_code == 403
    assert missing.status_code == 403
    assert good.status_code == 200 and good.json() == {"ok": True}


def test_unlocked_paper_behaves_unchanged():
    paper = _paper(locked=False)
    db = _FakeDb(paper, [])

    with patch("routers.reading_student.get_supabase_user", new=AsyncMock(return_value=_OWNER)), \
         patch("routers.reading_student.supabase_admin", db):
        detail = _client().get(f"/api/reading/test/{_TEST_SLUG}", headers=_AUTH)
        boot = _client().get(f"/api/reading/test/{_TEST_SLUG}/boot", headers=_AUTH)

    assert detail.status_code == 200
    assert detail.json()["locked"] is False
    assert "metadata" not in detail.json()

    assert boot.status_code == 200
    assert boot.json()["test"]["locked"] is False
    assert boot.json()["in_progress"] is None
    assert "metadata" not in boot.json()["test"]


def test_snapshot_never_returned_if_attempt_is_none():
    """Password check runs before the snapshot branch even if snapshot is non-None."""
    paper = _paper(locked=True)
    db = _FakeDb(paper, [], snapshot=_snapshot(paper))

    with patch("routers.reading_student.get_supabase_user", new=AsyncMock(return_value=_OWNER)), \
         patch("routers.reading_student.supabase_admin", db), \
         patch("services.mock_paper_policy.owned_delivery_snapshot", return_value=(None, _snapshot(paper))):
        detail = _client().get(f"/api/reading/test/{_TEST_SLUG}", headers=_AUTH)

    assert detail.status_code == 403
    assert _PASSWORD not in detail.text
