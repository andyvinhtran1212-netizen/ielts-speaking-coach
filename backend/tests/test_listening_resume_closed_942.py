"""Mục 942 (D-1216) — LISTENING-RESUME-CLOSED-1 real-route tests.

Covers every row and Phản biện condition in 942.md:
  1. Closed assignment or left class (both before & after deadline) with matching
     in_progress attempt -> 200, NO skill_drill_homework.
  2. Archived cohort (alone, with left class, or with closed assignment) -> 409 cohort_archived.
  3. Past due with matching in_progress attempt -> 200, NO skill_drill_homework.
  4. No attempt, submitted attempt, or attempt of another item -> 404/409, no paper returned.
  5. Expired resume_expires_at on matching attempt + closed assignment -> still blocked.
  6. Starting a NEW attempt when assignment is closed or student left class -> still blocked.
"""

from __future__ import annotations

import pytest
from fastapi import HTTPException

import test_listening_resume_past_due_926 as r926
import test_listening_test_dictation as fixtures
from routers import listening as router
from routers.listening import attempts as l_attempts
from services import maintenance_guard
from services.mock_paper_policy import PaperPolicyError


@pytest.mark.parametrize(
    "due_at,assignment_status,left_class",
    [
        (r926._FUTURE_DUE, "closed", False),
        (r926._PAST_DUE, "closed", False),
        (r926._FUTURE_DUE, "published", True),
        (r926._PAST_DUE, "published", True),
    ],
    ids=["closed_before_due", "closed_past_due", "left_before_due", "left_past_due"],
)
def test_resuming_closed_or_left_class_returns_200_without_drill_homework(
    monkeypatch, due_at, assignment_status, left_class,
):
    _db, auth, test, _assignment, attempt_id, _item = r926._world(
        monkeypatch,
        due_at=due_at,
        assignment_status=assignment_status,
        left_class=left_class,
    )
    payload = fixtures._run(
        router.get_published_listening_test(
            test["id"],
            authorization=auth,
            class_item="item",
            attempt_id=attempt_id,
        )
    )
    assert payload["id"] == test["id"]
    assert "skill_drill_homework" not in payload


@pytest.mark.parametrize(
    "assignment_status,left_class",
    [
        ("published", False),
        ("published", True),
        ("closed", False),
        ("closed", True),
    ],
    ids=["archived_only", "archived_and_left", "archived_and_closed", "archived_closed_left"],
)
def test_archived_cohort_always_returns_409_cohort_archived(monkeypatch, assignment_status, left_class):
    _db, auth, test, _assignment, attempt_id, _item = r926._world(
        monkeypatch,
        due_at=r926._FUTURE_DUE,
        assignment_status=assignment_status,
        left_class=left_class,
        archived_cohort=True,
    )
    with pytest.raises(HTTPException) as exc:
        fixtures._run(
            router.get_published_listening_test(
                test["id"],
                authorization=auth,
                class_item="item",
                attempt_id=attempt_id,
            )
        )
    assert exc.value.status_code == 409
    assert "cohort_archived" in str(exc.value.detail)


def test_expired_resume_with_closed_assignment_is_still_blocked(monkeypatch):
    """Phản biện mandatory guard: expired resume_expires_at must block reload when closed."""
    db, auth, test, _assignment, attempt_id, _item = r926._world(
        monkeypatch,
        due_at=r926._FUTURE_DUE,
        assignment_status="closed",
    )
    orig_rpc = db.rpc

    def _rpc_expired(name, params):
        if name == "fn_guard_owned_mock_attempt":
            return fixtures._RpcResult({
                "allowed": False,
                "reason": "resume_expired",
            })
        return orig_rpc(name, params)

    monkeypatch.setattr(db, "rpc", _rpc_expired)
    with pytest.raises(PaperPolicyError):
        fixtures._run(
            router.get_published_listening_test(
                test["id"],
                authorization=auth,
                class_item="item",
                attempt_id=attempt_id,
            )
        )


@pytest.mark.parametrize(
    "kwargs",
    [
        {"include_attempt": False},
        {"attempt_status": "submitted"},
        {"attempt_item_id": "other-item"},
    ],
    ids=["no_attempt", "submitted_attempt", "other_item"],
)
def test_closed_assignment_rejects_missing_submitted_or_other_attempt(monkeypatch, kwargs):
    _db, auth, test, _assignment, attempt_id, _item = r926._world(
        monkeypatch,
        due_at=r926._FUTURE_DUE,
        assignment_status="closed",
        **kwargs,
    )
    with pytest.raises(HTTPException) as exc:
        fixtures._run(
            router.get_published_listening_test(
                test["id"],
                authorization=auth,
                class_item="item",
                attempt_id=attempt_id if kwargs.get("include_attempt", True) else None,
            )
        )
    assert exc.value.status_code in (404, 409)


@pytest.mark.parametrize(
    "assignment_status,left_class",
    [
        ("closed", False),
        ("published", True),
    ],
    ids=["new_attempt_closed", "new_attempt_left_class"],
)
def test_new_attempt_when_closed_or_left_class_is_still_blocked(monkeypatch, assignment_status, left_class):
    monkeypatch.setattr(maintenance_guard, "in_maintenance", lambda: False)
    _db, auth, test, _assignment, _attempt_id, _item = r926._world(
        monkeypatch,
        due_at=r926._FUTURE_DUE,
        assignment_status=assignment_status,
        left_class=left_class,
        include_attempt=False,
    )
    with pytest.raises(HTTPException) as exc:
        fixtures._run(
            l_attempts.start_listening_test_attempt(
                test["id"],
                None,
                authorization=auth,
                class_item="item",
            )
        )
    assert exc.value.status_code == 400
