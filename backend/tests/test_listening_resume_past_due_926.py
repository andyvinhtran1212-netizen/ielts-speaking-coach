"""Mục 926 (D-1199) — LISTENING-RESUME-PAST-DUE-1 real-route tests.

Covers every row in 926.md:
  1. Past due, in_progress attempt matching class_item -> 200, NO skill_drill_homework.
  2. Save answer + submit after deadline -> succeeds with score, class ledger stays empty.
  3. Past due, archived cohort (is_active=False AND archived_at set) -> 409 cohort_archived.
  4. Past due, left class -> 404.
  5. Past due, closed assignment -> 404.
  6. Past due, attempt of another item / submitted attempt / no attempt -> 409.
  7. Not yet past due -> 200 with skill_drill_homework (unchanged).
  8. Dictation route after deadline -> still 409.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from uuid import UUID, uuid4

import pytest
from fastapi import HTTPException

import test_listening_test_dictation as fixtures
from routers import listening as router
from routers.listening import attempts as l_attempts
from services import class_assignment_service as cas
from services import listening_drill_homework

_PAST_DUE = (datetime.now(timezone.utc) - timedelta(days=2)).isoformat()
_FUTURE_DUE = (datetime.now(timezone.utc) + timedelta(days=2)).isoformat()
_NOW_ISO = datetime.now(timezone.utc).isoformat()
_EXPIRES_ISO = (datetime.now(timezone.utc) + timedelta(hours=2)).isoformat()


def _world(
    monkeypatch,
    *,
    due_at: str = _PAST_DUE,
    assignment_status: str = "published",
    attempt_status: str = "in_progress",
    attempt_item_id: str | None = "item",
    include_attempt: bool = True,
    archived_cohort: bool = False,
    left_class: bool = False,
):
    db, auth = fixtures._patch(monkeypatch)
    test = fixtures._seed_test(db, is_public=False, exam_only=True, test_type="full")
    test["total_questions"] = 1
    test["scoring_policy"] = "diagnostic"
    test["answer_key"] = [{"q_num": 1, "answer": "cat", "question_type": "fill"}]
    fixtures._seed_section(db, test["id"], 1, "A synthetic sentence.")

    assignment = {
        "id": "assignment",
        "cohort_id": "cohort",
        "skill": "listening",
        "content_id": test["id"],
        "status": assignment_status,
        "due_at": due_at,
        "content_config": {
            "delivery_mode": "assigned_practice",
            "skill_drill": {"dictation_required": True, "sections": [1]},
        },
    }
    cohort = {"id": "cohort", "status": "active", "is_active": True, "archived_at": None}
    if archived_cohort:
        # Must set BOTH is_active=False AND archived_at (not only status).
        cohort.update({"status": "archived", "is_active": False, "archived_at": _PAST_DUE})

    attempt_id = str(uuid4())
    attempts = []
    if include_attempt:
        attempts.append({
            "id": attempt_id,
            "test_id": test["id"],
            "user_id": "user-1",
            "class_assignment_item_id": attempt_item_id,
            "status": attempt_status,
            "answers": [],
            "started_at": _NOW_ISO,
            "created_at": _NOW_ISO,
            "resume_expires_at": _EXPIRES_ISO,
            "playback_started_at": None,
            "sitting_id": None,
            "attempt_purpose": "assigned_practice",
            "paper_revision": 0,
            "policy_revision": 0,
        })

    item_row = {
        "id": "item",
        "student_id": "student",
        "assignment_id": "assignment",
        "submitted_at": None,
        "artifact_id": None,
        "artifact_kind": None,
        "score": None,
    }
    db.tables.update(
        students=[{"id": "student", "user_id": "user-1", "cohort_id": None if left_class else "cohort"}],
        student_cohort_memberships=[{
            "id": "member",
            "student_id": "student",
            "cohort_id": "cohort",
            "is_active": not left_class,
        }],
        cohorts=[cohort],
        class_assignment_items=[item_row],
        class_assignments=[assignment],
        listening_test_attempts=attempts,
        listening_test_questions=[{"id": "q-1", "test_id": test["id"], "q_num": 1, "section_num": 1, "answer": "cat", "question_type": "fill"}],
        mock_paper_attempt_snapshots=[{
            "skill": "listening",
            "attempt_id": attempt_id,
            "marking_rows": [{
                "id": "ex-1",
                "section_num": 1,
                "payload": {
                    "template_kind": "fill",
                    "answers": [{"q_num": 1, "answer": "cat"}],
                },
            }],
            "paper_row": dict(test),
            "source_rows": [],
            "passage_order_by_id": {},
            "scoring_override_rows": [],
        }] if include_attempt else [],
    )

    original_rpc = db.rpc

    def rpc(name, params):
        if name == "fn_resolve_mock_paper_access" and params.get("p_class_item_id"):
            return fixtures._RpcResult({
                "allowed": True,
                "attempt_purpose": "assigned_practice",
                "attempt_id": params.get("p_attempt_id") or (attempt_id if include_attempt else None),
                "paper_revision": 0,
                "policy_revision": 0,
            })
        if name == "fn_guard_owned_mock_attempt":
            return fixtures._RpcResult({"allowed": True})
        if name == "fn_upsert_listening_answer":
            aid = params["p_attempt_id"]
            att = next(a for a in db.tables["listening_test_attempts"] if a["id"] == aid)
            q_num = params["p_q_num"]
            ans = params.get("p_user_answer", params.get("p_answer"))
            att["answers"] = [x for x in att["answers"] if x["q_num"] != q_num] + [{"q_num": q_num, "user_answer": ans}]
            return fixtures._RpcResult(att["answers"])
        if name == "fn_insert_listening_answer_once":
            aid = params["p_attempt_id"]
            att = next(a for a in db.tables["listening_test_attempts"] if a["id"] == aid)
            q_num = params["p_q_num"]
            ans = params.get("p_user_answer", params.get("p_answer"))
            att["answers"] = [x for x in att["answers"] if x["q_num"] != q_num] + [{"q_num": q_num, "user_answer": ans}]
            return fixtures._RpcResult({"ok": True, "inserted": True, "answers": att["answers"]})
        return original_rpc(name, params)

    orig_table = db.table

    def _table(name: str):
        q = orig_table(name)
        orig_eq = q.eq

        def _eq(col, val):
            if name == "listening_test_attempts" and col == "answers" and isinstance(val, str):
                import json
                try:
                    return orig_eq(col, json.loads(val))
                except Exception:
                    return orig_eq(col, val)
            return orig_eq(col, val)

        q.eq = _eq
        return q

    monkeypatch.setattr(db, "table", _table)
    monkeypatch.setattr(db, "rpc", rpc)
    monkeypatch.setattr(router, "_assemble_listening_player_payload", lambda *_a, **_kw: {"id": test["id"], "test_type": "full"})
    monkeypatch.setattr(l_attempts, "supabase_admin", db)
    monkeypatch.setattr(l_attempts, "_require_auth", router._require_auth)
    return db, auth, test, assignment, attempt_id, item_row


def test_past_due_in_progress_resumes_saves_submits_and_keeps_ledger_empty(monkeypatch):
    db, auth, test, assignment, attempt_id, item_row = _world(monkeypatch, due_at=_PAST_DUE)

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

    # Dictation stays 409 after deadline.
    with pytest.raises(HTTPException) as dict_exc:
        fixtures._run(router.get_listening_test_dictation(test["id"], authorization=auth, class_item="item"))
    assert dict_exc.value.status_code == 409

    # Save answer after deadline succeeds.
    from services import mock_correction_service as mcs
    monkeypatch.setattr(l_attempts.blackeye, "attempt_is_blackeye", lambda *_a, **_k: False)
    monkeypatch.setattr(mcs, "record_answer_commit", lambda *_a, **_k: None)
    monkeypatch.setattr(mcs, "finalize_item_observations", lambda *_a, **_k: False)
    monkeypatch.setattr(mcs, "capture_required_envelope", lambda *_a, **_k: None)
    monkeypatch.setattr(l_attempts, "note_persisted_exam_result", lambda *_a, **_k: None)

    save_res = fixtures._run(
        l_attempts.patch_listening_test_attempt_answer(
            UUID(attempt_id),
            l_attempts.TestAttemptAnswerPatchRequest(q_num=1, user_answer="cat"),
            authorization=auth,
        )
    )
    assert save_res is not None
    assert db.tables["listening_test_attempts"][0]["answers"] == [{"q_num": 1, "user_answer": "cat"}]

    # Submit after deadline scores normally, while class ledger stays EMPTY.
    submit_res = fixtures._run(
        l_attempts.submit_listening_test_attempt(
            UUID(attempt_id),
            None,
            authorization=auth,
        )
    )
    assert submit_res["score"] == 1
    assert item_row["submitted_at"] is None
    assert cas.reconcile_test_attempts(db, [assignment]) == 0
    assert db.tables["class_assignment_items"][0]["submitted_at"] is None


def test_past_due_archived_cohort_returns_409_cohort_archived(monkeypatch):
    _db, auth, test, _assignment, attempt_id, _item = _world(
        monkeypatch, due_at=_PAST_DUE, archived_cohort=True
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


def test_past_due_left_class_returns_200_without_drill_homework(monkeypatch):
    # Mục 942 (D-1216): lượt đang dở đúng bài vẫn tải lại được khi rời lớp (không kèm skill_drill_homework).
    _db, auth, test, _assignment, attempt_id, _item = _world(
        monkeypatch, due_at=_PAST_DUE, left_class=True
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


def test_past_due_closed_assignment_returns_200_without_drill_homework(monkeypatch):
    # Mục 942 (D-1216): lượt đang dở đúng bài vẫn tải lại được khi bài đã đóng (không kèm skill_drill_homework).
    _db, auth, test, _assignment, attempt_id, _item = _world(
        monkeypatch, due_at=_PAST_DUE, assignment_status="closed"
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
    "kwargs",
    [
        {"attempt_item_id": "other-item"},
        {"attempt_status": "submitted"},
        {"include_attempt": False},
    ],
    ids=["other_item", "submitted_attempt", "no_attempt"],
)
def test_past_due_wrong_submitted_or_missing_attempt_returns_409(monkeypatch, kwargs):
    _db, auth, test, _assignment, attempt_id, _item = _world(monkeypatch, due_at=_PAST_DUE, **kwargs)
    with pytest.raises(HTTPException) as exc:
        fixtures._run(
            router.get_published_listening_test(
                test["id"],
                authorization=auth,
                class_item="item",
                attempt_id=attempt_id if kwargs.get("include_attempt", True) else None,
            )
        )
    assert exc.value.status_code == 409


def test_before_deadline_keeps_skill_drill_homework(monkeypatch):
    _db, auth, test, assignment, attempt_id, _item = _world(monkeypatch, due_at=_FUTURE_DUE)
    payload = fixtures._run(
        router.get_published_listening_test(
            test["id"],
            authorization=auth,
            class_item="item",
            attempt_id=attempt_id,
        )
    )
    assert payload["id"] == test["id"]
    assert payload.get("skill_drill_homework") == listening_drill_homework.drill_config(assignment)
