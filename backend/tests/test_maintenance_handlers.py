"""PUBLICSITE-0059 FR-016 (H50): the maintenance guard, exercised through the REAL routes.

Each case sends a request to the real router via ``TestClient(main.app)`` with the
runtime flag ``maintenance_mode`` forced on or off. Collaborators that would need a
database are replaced, but the handler, its ordering and ``maintenance_guard`` are the
production code, so a guard moved before a resume branch (the #2798 mistake) fails here.

"Passes the guard" is proven by reaching a downstream sentinel: a collaborator that
runs only AFTER the guard is replaced by one raising HTTP 418, so a 418 means the
request was not refused for maintenance and a 503 means it was.
"""

from __future__ import annotations

import sys
from pathlib import Path
from unittest.mock import AsyncMock, patch

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).parent.parent))

from services import maintenance_guard, runtime_flags

AUTH = {"Authorization": "Bearer learner.jwt"}
USER = {"id": "11111111-1111-4111-8111-111111111111", "email": "learner@example.test"}
TEST_ID = "22222222-2222-4222-8222-222222222222"


@pytest.fixture()
def client() -> TestClient:
    from main import app
    return TestClient(app)


def _flag(on: bool):
    """Force only ``maintenance_mode``; every other flag keeps its real answer."""
    real = runtime_flags.is_enabled

    def fake(name, *args, **kwargs):
        if name == maintenance_guard.MAINTENANCE_FLAG:
            return on
        return real(name, *args, **kwargs)

    return patch.object(runtime_flags, "is_enabled", side_effect=fake)


def _sentinel(*_a, **_k):
    raise HTTPException(status_code=418, detail="reached-after-guard")


def _assert_maintenance(response) -> None:
    assert response.status_code == 503, response.text
    detail = response.json()["detail"]
    assert detail["code"] == "maintenance"
    assert detail["error_code"] == "maintenance"
    assert response.headers.get("retry-after") == "300"


# ---------------------------------------------------------------------------
# Speaking: POST /sessions
# ---------------------------------------------------------------------------

def _session_patches(*, sitting_or_attempt: str | None):
    from routers import sessions
    return [
        patch.object(sessions, "get_supabase_user", AsyncMock(return_value=USER)),
        patch.object(sessions, "_require_active", lambda *_: None),
        patch.object(sessions, "_require_permission", lambda *_: None),
        patch.object(sessions, "_resolve_full_test_attempt_id", lambda *_: sitting_or_attempt),
        patch.object(sessions, "_find_replayable_full_test_part", lambda *_: None),
        # the first call AFTER the guard: proves the request got past it
        patch.object(sessions.staff_guard, "holds_admin_privilege", _sentinel),
    ]


def _post_session(client, **extra):
    return client.post("/sessions", headers=AUTH, json={"mode": "practice", "part": 1, "topic": "Hometown", **extra})


def _run(patches, fn):
    from contextlib import ExitStack
    with ExitStack() as stack:
        for p in patches:
            stack.enter_context(p)
        return fn()


def test_speaking_session_without_a_sitting_is_new_work(client):
    with _flag(True):
        _assert_maintenance(_run(_session_patches(sitting_or_attempt=None), lambda: _post_session(client)))


def test_speaking_session_bound_to_a_sitting_is_not_blocked(client):
    with _flag(True):
        r = _run(_session_patches(sitting_or_attempt=None), lambda: _post_session(client, sitting_id="33333333-3333-4333-8333-333333333333"))
    assert r.status_code == 418, r.text


def test_speaking_part_two_of_a_running_full_test_is_not_blocked(client):
    with _flag(True):
        r = _run(_session_patches(sitting_or_attempt="44444444-4444-4444-8444-444444444444"),
                 lambda: _post_session(client, previous_session_id="55555555-5555-4555-8555-555555555555", part=2, mode="test_full"))
    assert r.status_code == 418, r.text


def test_speaking_retry_with_the_id_of_an_owned_session_is_an_idempotent_replay(client):
    from routers import sessions
    cid = "99999999-9999-4999-8999-999999999999"
    with _flag(True), patch.object(sessions, "_owned_session_exists", lambda uid, sid: str(sid) == cid):
        replay = _run(_session_patches(sitting_or_attempt=None), lambda: _post_session(client, client_session_id=cid))
        fresh = _run(_session_patches(sitting_or_attempt=None),
                     lambda: _post_session(client, client_session_id="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"))
    assert replay.status_code == 418, replay.text   # passed the guard, on to the RPC that replays
    _assert_maintenance(fresh)                      # an id that does not exist yet is new work


def test_speaking_session_flag_off_is_unchanged(client):
    with _flag(False):
        r = _run(_session_patches(sitting_or_attempt=None), lambda: _post_session(client))
    assert r.status_code == 418, r.text


# ---------------------------------------------------------------------------
# Course pronunciation: POST /api/quiz/course/pronunciation/submit
# ---------------------------------------------------------------------------

def _post_pronunciation(client):
    return client.post(
        "/api/quiz/course/pronunciation/submit", headers=AUTH,
        data={"bank_id": TEST_ID, "client_id": TEST_ID, "sentence_ids": "not-json"},
        files=[("recordings", ("a.webm", b"x", "audio/webm"))],
    )


def _pronunciation_patches(*, existing=None, item=None):
    from routers import course_pronunciation
    from services import course_pronunciation as svc
    return [
        patch.object(course_pronunciation, "get_supabase_user", AsyncMock(return_value=USER)),
        patch.object(svc, "_existing_by_client", lambda *_a, **_k: existing),
        patch.object(svc, "_assignment_item", lambda *_a, **_k: item),
    ]


def test_course_pronunciation_first_submission_is_new_work(client):
    with _flag(True):
        _assert_maintenance(_run(_pronunciation_patches(item={"id": "i", "opened_at": None}), lambda: _post_pronunciation(client)))


def test_course_pronunciation_retry_of_an_earlier_submission_is_running_work(client):
    with _flag(True):
        r = _run(_pronunciation_patches(existing={"id": "sub-1"}), lambda: _post_pronunciation(client))
    assert r.status_code == 422, r.text  # past the guard, into the handler's own validation


def test_course_pronunciation_section_of_an_opened_assignment_is_running_work(client):
    with _flag(True):
        r = _run(_pronunciation_patches(item={"id": "i", "opened_at": "2026-12-01T08:00:00Z"}), lambda: _post_pronunciation(client))
    assert r.status_code == 422, r.text


def test_course_pronunciation_flag_off_reaches_validation(client):
    with _flag(False):
        r = _run(_pronunciation_patches(item={"id": "i", "opened_at": None}), lambda: _post_pronunciation(client))
    assert r.status_code == 422, r.text  # the handler's own "invalid sentence list", not maintenance


# ---------------------------------------------------------------------------
# Listening dictation: POST /api/listening/tests/{id}/dictation/attempts
# ---------------------------------------------------------------------------

def _dictation_patches(previous):
    from routers.listening import dictation
    return [
        patch.object(dictation, "_require_auth", AsyncMock(return_value=USER)),
        patch.object(dictation, "_published_test_for_dictation", lambda *_: {"id": TEST_ID}),
        patch.object(dictation, "_find_latest_in_progress_dictation_attempt", lambda *_: previous),
        patch.object(dictation, "is_resume_active", lambda row: True),
        patch.object(dictation, "bind_owned_attempt", lambda *_: None),
        patch.object(dictation, "_dictation_attempt_response", lambda row: {
            "attempt_id": row["id"], "test_id": TEST_ID, "section_num": 1, "status": "in_progress",
            "units": [], "answers": [], "grading_version": "legacy-whitespace-v1",
        }),
    ]


def _post_dictation(client):
    return client.post(f"/api/listening/tests/{TEST_ID}/dictation/attempts?section_num=1", headers=AUTH, json={})


def test_dictation_new_attempt_is_new_work(client):
    with _flag(True):
        _assert_maintenance(_run(_dictation_patches(None), lambda: _post_dictation(client)))


def test_dictation_resumes_the_running_attempt_during_maintenance(client):
    with _flag(True):
        r = _run(_dictation_patches({"id": "attempt-1"}), lambda: _post_dictation(client))
    assert r.status_code == 200, r.text
    assert r.json()["created"] is False


# ---------------------------------------------------------------------------
# Reading: anonymous share start
# ---------------------------------------------------------------------------

def _share_patches():
    from routers import reading_student as rs
    return [
        patch.object(rs, "_throttle_share_start", lambda *_: None),
        patch.object(rs, "_resolve_share", lambda *_a, **_k: {"id": TEST_ID, "metadata": {"share": {"token": "t"}}}),
        patch.object(rs, "_assert_exam_content_allowed", lambda *_a, **_k: None),
        patch.object(rs, "_test_is_public", lambda *_: True),
        patch.object(rs, "admit_start", _sentinel),  # first call after the guard
    ]


def _post_share(client):
    return client.post("/api/reading/test/share/tok/attempts", json={})


def test_reading_share_start_is_new_work(client):
    with _flag(True):
        _assert_maintenance(_run(_share_patches(), lambda: _post_share(client)))


def test_reading_share_start_flag_off_is_unchanged(client):
    with _flag(False):
        r = _run(_share_patches(), lambda: _post_share(client))
    assert r.status_code == 418, r.text


# ---------------------------------------------------------------------------
# Reading: authenticated start (standalone vs mock_delivery)
# ---------------------------------------------------------------------------

def _reading_start_patches(purpose: str):
    from routers import reading_student as rs
    decision = {"attempt_purpose": purpose, "mock_sitting_id": "33333333-3333-4333-8333-333333333333"}
    return [
        patch.object(rs, "_require_auth", AsyncMock(return_value=USER)),
        patch.object(rs, "_fetch_published_test", lambda *_: {"id": TEST_ID}),
        patch.object(rs, "_assert_exam_content_allowed", lambda *_a, **_k: decision),
        patch.object(rs, "_require_test_unlocked", lambda *_: None),
        patch.object(rs, "admit_start", lambda *_: None),
        patch.object(rs, "bind_owned_attempt", lambda *_a, **_k: None),
        patch("services.mock_paper_policy.admit_mock_attempt",
              lambda *_a, **_k: {"attempt_id": "att-1", "status": "in_progress", "acquired_existing": False}),
        patch("services.mock_attempt_flags.review_flag_state", lambda *_a, **_k: {}),
        # first call after the guard on the standalone path
        patch.object(rs, "validate_class_item_for_test", _sentinel),
    ]


def _post_reading_start(client, class_item=None):
    url = f"/api/reading/test/{TEST_ID}/attempts" + (f"?class_item={class_item}" if class_item else "")
    return client.post(url, headers=AUTH, json={})


def test_reading_standalone_start_is_new_work(client):
    with _flag(True):
        _assert_maintenance(_run(_reading_start_patches("delivery"), lambda: _post_reading_start(client)))


def test_reading_mock_delivery_attempt_is_accepted_during_maintenance(client):
    with _flag(True):
        r = _run(_reading_start_patches("mock_delivery"), lambda: _post_reading_start(client))
    assert r.status_code == 200, r.text
    assert r.json()["attempt_id"] == "att-1"


def test_reading_standalone_start_flag_off_is_unchanged(client):
    with _flag(False):
        r = _run(_reading_start_patches("delivery"), lambda: _post_reading_start(client, class_item="66666666-6666-4666-8666-666666666666"))
    assert r.status_code == 418, r.text


# ---------------------------------------------------------------------------
# Class assignment: POST /api/class/assignments/{item_id}/start
# ---------------------------------------------------------------------------

ITEM_ID = "77777777-7777-4777-8777-777777777777"


class _FakeTable:
    def __init__(self, rows):
        self._rows = rows

    def select(self, *_a, **_k): return self
    def eq(self, *_a, **_k): return self
    def limit(self, *_a, **_k): return self
    def is_(self, *_a, **_k): return self
    def gt(self, *_a, **_k): return self
    def update(self, *_a, **_k): return self
    def execute(self):
        from types import SimpleNamespace
        return SimpleNamespace(data=self._rows)


class _FakeDb:
    def __init__(self, tables):
        self._tables = tables

    def table(self, name):
        return _FakeTable(self._tables.get(name, []))


def _class_start_patches(item):
    from routers import class_student as cs
    assignment = {"id": "assign-1", "skill": "reading", "cohort_id": "c1", "content_id": TEST_ID, "content_config": {}}
    db = _FakeDb({"class_assignment_items": [item], "class_assignments": [assignment]})
    return [
        patch.object(cs, "get_supabase_user", AsyncMock(return_value=USER)),
        patch.object(cs, "_student_for_user", lambda *_a, **_k: {"id": "stu-1", "cohort_id": "c1"}),
        patch.object(cs, "supabase_admin", db),
        patch.object(cs, "student_is_active_in_cohort", lambda *_a, **_k: True),
        patch.object(cs, "is_assignment_open", lambda *_: True),
        patch.object(cs, "is_accepting_submissions", lambda *_: True),
        patch.object(cs, "cohort_accepts_work", lambda *_a, **_k: True),
        patch("services.listening_blackeye.assignment_is_blackeye", lambda *_a, **_k: False),
        patch.object(cs, "assignment_timer_state", _sentinel),  # first call after the guard
    ]


def _post_class_start(client):
    return client.post(f"/api/class/assignments/{ITEM_ID}/start", headers=AUTH)


def test_class_assignment_never_opened_is_new_work(client):
    item = {"id": ITEM_ID, "assignment_id": "assign-1", "student_id": "stu-1", "state": "assigned", "opened_at": None}
    with _flag(True):
        _assert_maintenance(_run(_class_start_patches(item), lambda: _post_class_start(client)))


def test_class_assignment_already_opened_is_reopened_during_maintenance(client):
    item = {"id": ITEM_ID, "assignment_id": "assign-1", "student_id": "stu-1", "state": "opened",
            "opened_at": "2026-12-01T08:00:00Z"}
    with _flag(True):
        r = _run(_class_start_patches(item), lambda: _post_class_start(client))
    assert r.status_code == 418, r.text


def test_class_assignment_flag_off_is_unchanged(client):
    item = {"id": ITEM_ID, "assignment_id": "assign-1", "student_id": "stu-1", "state": "assigned", "opened_at": None}
    with _flag(False):
        r = _run(_class_start_patches(item), lambda: _post_class_start(client))
    assert r.status_code == 418, r.text


# ---------------------------------------------------------------------------
# Read-only POSTs keep working (they create nothing)
# ---------------------------------------------------------------------------

def test_vocab_context_links_lookup_is_not_blocked(client):
    from routers import vocab_units
    from services import vocab_context_links
    with _flag(True), \
            patch.object(vocab_units, "get_supabase_user", AsyncMock(return_value=USER)), \
            patch.object(vocab_units, "_require_learner_gate", lambda *_: None), \
            patch.object(vocab_context_links, "resolve_context_links", lambda terms: {"links": []}):
        r = client.post("/api/me/vocabulary/context-links", headers=AUTH, json={"terms": ["actually"]})
    assert r.status_code == 200, r.text


def test_course_listening_audio_url_is_not_blocked(client):
    from routers import quiz
    with _flag(True), \
            patch.object(quiz, "get_supabase_user", AsyncMock(return_value=USER)), \
            patch.object(quiz.quiz_service, "course_listening_audio", lambda **_k: {"audio": "signed"}):
        r = client.post("/api/quiz/course/listening-audio", headers=AUTH, json={"bank_id": TEST_ID})
    assert r.status_code == 200, r.text


# ---------------------------------------------------------------------------
# Listening: POST /api/listening/tests/{id}/attempts
# ---------------------------------------------------------------------------

def _listening_patches(purpose: str, *, open_attempt: bool, blackeye: bool = False, policy: str = "report_only"):
    from routers.listening import attempts
    test_row = {"id": TEST_ID, "status": "published", "scoring_policy": policy, "full_audio_storage_path": "a.mp3"}
    decision = {"attempt_purpose": purpose, "mock_sitting_id": "33333333-3333-4333-8333-333333333333"}
    return [
        patch.object(attempts, "_require_auth", AsyncMock(return_value=USER)),
        patch.object(attempts, "supabase_admin", _FakeDb({"listening_tests": [test_row]})),
        patch.object(attempts.blackeye, "is_blackeye", lambda *_: blackeye),
        patch.object(attempts, "_assert_listening_exam_content_allowed", lambda *_a, **_k: decision),
        patch.object(attempts, "_has_resumable_programme_attempt", lambda *_: open_attempt),
        patch.object(attempts, "_has_blackeye_attempt", lambda *_: open_attempt),
        # first call after the guard on the non-mock path (the mock path calls it BEFORE returning)
        patch.object(attempts, "admit_start", (lambda *_: None) if purpose == "mock_delivery" else _sentinel),
        patch.object(attempts, "bind_owned_attempt", lambda *_a, **_k: None),
        patch("services.mock_paper_policy.admit_mock_attempt",
              lambda *_a, **_k: {"attempt_id": "att-1", "status": "in_progress", "acquired_existing": False}),
        patch("services.mock_attempt_flags.review_flag_state", lambda *_a, **_k: {}),
    ]


def _post_listening(client, query="standalone=true", json_body=None):
    return client.post(
        f"/api/listening/tests/{TEST_ID}/attempts?{query}",
        headers=AUTH,
        json={} if json_body is None else json_body,
    )


def test_listening_standalone_programme_new_attempt_is_new_work(client):
    with _flag(True):
        _assert_maintenance(_run(_listening_patches("delivery", open_attempt=False), lambda: _post_listening(client)))


def test_listening_standalone_programme_resumes_open_attempt(client):
    with _flag(True):
        r = _run(_listening_patches("delivery", open_attempt=True), lambda: _post_listening(client))
    assert r.status_code == 418, r.text


def test_listening_start_over_path_is_new_work_even_with_an_open_attempt(client):
    # Not standalone: this path abandons the open attempt and creates a new one.
    with _flag(True):
        _assert_maintenance(_run(_listening_patches("delivery", open_attempt=True), lambda: _post_listening(client, "")))


def test_listening_mock_delivery_attempt_is_accepted_during_maintenance(client):
    with _flag(True):
        r = _run(_listening_patches("mock_delivery", open_attempt=False), lambda: _post_listening(client, ""))
    assert r.status_code == 200, r.text
    assert r.json()["attempt_id"] == "att-1"


def test_listening_blackeye_start_creates_only_when_no_attempt_is_open(client):
    from routers.listening import attempts
    valid_binding = {
        "blackeye_binding": {
            "programme_id": "blackeye-v5-upper-listening",
            "collection_id": "blackeye-v5-upper",
            "source_contract": "blackeye_u1_v1",
            "unit_id": "U1",
            "activity_id": "U1-A01",
            "content_revision": "rev-1",
            "policy_revision": "pol-1",
        }
    }
    with _flag(True):
        _assert_maintenance(_run(_listening_patches("delivery", open_attempt=False, blackeye=True), lambda: _post_listening(client, "")))
        r = _run(_listening_patches("delivery", open_attempt=True, blackeye=True) + [
            patch.object(attempts.blackeye, "start", _sentinel)], lambda: _post_listening(client, "", json_body=valid_binding))
    assert r.status_code == 418, r.text


def test_listening_start_flag_off_is_unchanged(client):
    with _flag(False):
        r = _run(_listening_patches("delivery", open_attempt=False), lambda: _post_listening(client, ""))
    assert r.status_code == 418, r.text


# ---------------------------------------------------------------------------
# Writing: admissions + start (new work) vs saves and submits (never guarded)
# ---------------------------------------------------------------------------

ASSIGNMENT_ID = "88888888-8888-4888-8888-888888888888"
STUDENT = {"id": "stu-1", "user_id": USER["id"]}


def _not_maintenance(response) -> None:
    body = response.json() if response.headers.get("content-type", "").startswith("application/json") else {}
    detail = body.get("detail") if isinstance(body, dict) else None
    assert not (isinstance(detail, dict) and detail.get("code") == "maintenance"), response.text


@pytest.fixture()
def writing_client(client):
    from main import app
    from routers import writing_student
    app.dependency_overrides[writing_student.require_writing_permission] = lambda: STUDENT
    yield client
    app.dependency_overrides.pop(writing_student.require_writing_permission, None)


def _writing_admission_patches(started: bool):
    from routers import writing_student as ws
    return [
        patch.object(ws.core_admission, "require_admission_access", lambda *_a, **_k: None),
        patch.object(ws, "_writing_assignment_started", lambda *_: started),
        patch.object(ws, "_require_class_accepts_admission", _sentinel),  # first call after the guard
    ]


@pytest.mark.parametrize("path,body", [
    ("baseline-entry", {"protocol": "baseline-v1", "launch_nonce": TEST_ID, "allow_start": True}),
    ("admissions", {"protocol": "admission-v1", "launch_nonce": TEST_ID}),
])
def test_writing_admission_of_a_new_assignment_is_new_work(writing_client, path, body):
    with _flag(True):
        r = _run(_writing_admission_patches(started=False),
                 lambda: writing_client.post(f"/api/writing/my-assignments/{ASSIGNMENT_ID}/{path}", headers=AUTH, json=body))
    _assert_maintenance(r)


@pytest.mark.parametrize("path,body", [
    ("baseline-entry", {"protocol": "baseline-v1", "launch_nonce": TEST_ID, "allow_start": True}),
    ("admissions", {"protocol": "admission-v1", "launch_nonce": TEST_ID}),
])
def test_writing_admission_of_a_running_assignment_is_not_blocked(writing_client, path, body):
    with _flag(True):
        r = _run(_writing_admission_patches(started=True),
                 lambda: writing_client.post(f"/api/writing/my-assignments/{ASSIGNMENT_ID}/{path}", headers=AUTH, json=body))
    assert r.status_code == 418, r.text


def _writing_start_patches(row):
    from routers import writing_student as ws
    return [
        patch.object(ws, "supabase_admin", _FakeDb({"writing_assignments": [row]})),
        patch.object(ws, "bind_owned_attempt", lambda *_a, **_k: None),
        patch.object(ws, "_require_class_accepts_work", lambda *_a, **_k: None),
        patch.object(ws, "_require_writing_renderer_lease", lambda *_a, **_k: None),
        patch.object(ws, "_ACTIVE_ASSIGNMENT_STATES", ("pending", "in_progress")),
    ]


def test_writing_first_start_is_new_work(writing_client):
    row = {"status": "pending", "started_at": None, "is_timed": True}
    with _flag(True):
        r = _run(_writing_start_patches(row), lambda: writing_client.post(
            f"/api/writing/my-assignments/{ASSIGNMENT_ID}/start", headers=AUTH))
    _assert_maintenance(r)


def test_writing_restart_click_on_a_running_clock_is_not_blocked(writing_client):
    row = {"status": "in_progress", "started_at": "2026-12-01T08:00:00Z", "is_timed": True, "time_limit_minutes": 40}
    with _flag(True):
        r = _run(_writing_start_patches(row), lambda: writing_client.post(
            f"/api/writing/my-assignments/{ASSIGNMENT_ID}/start", headers=AUTH))
    _not_maintenance(r)


RUNNING_STUDENT = {"id": "cccccccc-cccc-4ccc-8ccc-cccccccccccc", "user_id": USER["id"]}

RUNNING_WORK_CASE_IDS = (
    "writing_upsert_my_draft",
    "writing_submit_my_assignment",
    "writing_reconcile_my_writing_admission",
    "writing_log_paste",
    "reading_submit_reading_test_attempt",
    "listening_submit_listening_test_attempt",
    "listening_submit_dictation_session",
    "speaking_complete_session",
    "speaking_grade_response_endpoint",
)


def _running_work_cases():
    from types import SimpleNamespace
    from routers import grading, reading_student as rs, sessions, writing_student as ws
    from routers.listening import attempts, dictation

    active_writing = {"id": ASSIGNMENT_ID, "student_id": RUNNING_STUDENT["id"], "status": "in_progress"}
    active_attempt = {"id": TEST_ID, "user_id": USER["id"], "status": "in_progress"}
    active_session = {"id": TEST_ID, "user_id": USER["id"], "part": 1, "status": "in_progress"}

    return {
        "writing_upsert_my_draft": (
            ws.upsert_my_draft,
            [
                patch.object(ws, "_resolve_active_assignment", lambda *_a, **_k: active_writing),
                patch.object(ws, "bind_owned_attempt", lambda *_a, **_k: None),
                patch.object(ws, "_require_class_accepts_work", _sentinel),
            ],
            lambda c: c.patch(
                f"/api/writing/my-assignments/{ASSIGNMENT_ID}/draft",
                headers=AUTH,
                json={"draft_text": "still writing"},
            ),
        ),
        "writing_submit_my_assignment": (
            ws.submit_my_assignment,
            [
                patch.object(ws.activation_gate, "ensure_account_active", lambda *_a, **_k: None),
                patch.object(ws, "get_user_access_code_permissions", lambda *_a, **_k: {}),
                patch.object(ws, "has_writing_permission", lambda *_a, **_k: True),
                patch.object(ws, "_resolve_active_assignment", lambda *_a, **_k: active_writing),
                patch.object(ws, "bind_owned_attempt", lambda *_a, **_k: None),
                patch.object(ws, "_replay_committed_submission", _sentinel),
            ],
            lambda c: c.post(
                f"/api/writing/my-assignments/{ASSIGNMENT_ID}/submit",
                headers=AUTH,
                json={"essay_text": "My final essay."},
            ),
        ),
        "writing_reconcile_my_writing_admission": (
            ws.reconcile_my_writing_admission,
            [
                patch.object(ws.core_admission, "require_admission_access", lambda *_a, **_k: None),
                patch.object(ws.core_admission, "reconcile_writing_admission", AsyncMock(side_effect=_sentinel)),
            ],
            lambda c: c.post(
                f"/api/writing/my-assignments/{ASSIGNMENT_ID}/admissions/{TEST_ID}/reconcile",
                headers=AUTH,
                json={"protocol": "admission-v1"},
            ),
        ),
        "writing_log_paste": (
            ws.log_paste,
            [
                patch.object(ws, "supabase_admin", _FakeDb({"writing_assignments": [active_writing]})),
                patch.object(ws, "_ACTIVE_ASSIGNMENT_STATES", ("pending", "in_progress")),
                patch.object(ws, "_require_writing_renderer_lease", _sentinel),
            ],
            lambda c: c.post(
                f"/api/writing/my-assignments/{ASSIGNMENT_ID}/paste-log",
                headers=AUTH,
                json={"char_count": 120, "blocked": False},
            ),
        ),
        "reading_submit_reading_test_attempt": (
            rs.submit_reading_test_attempt,
            [
                patch.object(rs, "_optional_auth", AsyncMock(return_value=USER)),
                patch.object(rs, "_attempt_write_keys", AsyncMock(return_value=())),
                patch.object(rs, "_fetch_attempt_owned", lambda *_a, **_k: active_attempt),
                patch.object(rs, "bind_owned_attempt", lambda *_a, **_k: None),
                patch.object(rs, "require_resume_active", _sentinel),
            ],
            lambda c: c.post(
                f"/api/reading/test/attempts/{TEST_ID}/submit",
                headers=AUTH,
                json={"answers": []},
            ),
        ),
        "listening_submit_listening_test_attempt": (
            attempts.submit_listening_test_attempt,
            [
                patch.object(attempts, "_require_auth", AsyncMock(return_value=USER)),
                patch.object(attempts, "_fetch_attempt_or_404", lambda *_a, **_k: active_attempt),
                patch.object(attempts, "bind_owned_attempt", lambda *_a, **_k: None),
                patch.object(attempts.blackeye, "attempt_is_blackeye", _sentinel),
            ],
            lambda c: c.post(
                f"/api/listening/tests/attempts/{TEST_ID}/submit",
                headers=AUTH,
                json={},
            ),
        ),
        "listening_submit_dictation_session": (
            dictation.submit_listening_dictation_session,
            [
                patch.object(dictation, "_require_auth", AsyncMock(return_value=USER)),
                patch.object(dictation, "_dictation_session_by_attempt", lambda *_a, **_k: None),
                patch.object(dictation, "_dictation_attempt_or_404", _sentinel),
            ],
            lambda c: c.post(
                "/api/listening/tests/dictation/session",
                headers=AUTH,
                json={
                    "attempt_id": TEST_ID,
                    "test_id": TEST_ID,
                    "section_num": 1,
                    "sentences": [{"sentence_idx": 0, "user_transcript": "hello"}],
                },
            ),
        ),
        "speaking_complete_session": (
            sessions.complete_session,
            [
                patch.object(sessions, "get_supabase_user", AsyncMock(return_value=USER)),
                patch.object(sessions, "supabase_admin", _FakeDb({"sessions": [active_session]})),
                patch.object(sessions, "bind_owned_attempt", lambda *_a, **_k: None),
                patch.object(sessions, "require_resume_active", _sentinel),
            ],
            lambda c: c.patch(f"/sessions/{TEST_ID}/complete", headers=AUTH),
        ),
        "speaking_grade_response_endpoint": (
            grading.grade_response_endpoint,
            [
                patch.object(grading, "get_supabase_user", AsyncMock(return_value=USER)),
                patch.object(grading, "aexecute", AsyncMock(return_value=SimpleNamespace(data=[active_session]))),
                patch.object(grading, "require_resume_active", lambda *_a, **_k: None),
                patch.object(grading, "require_speaking_entitlement", _sentinel),
            ],
            lambda c: c.post(
                f"/sessions/{TEST_ID}/responses",
                headers=AUTH,
                data={"question_id": TEST_ID},
                files=[("audio_file", ("answer.webm", b"audio", "audio/webm"))],
            ),
        ),
    }


@pytest.mark.parametrize("case_id", RUNNING_WORK_CASE_IDS)
def test_running_work_handlers_are_not_blocked_during_maintenance(client, case_id):
    """Saves, submits, uploads and completions of work already under way are never guarded:
    their clocks run on the server. Exercised through real HTTP routes with maintenance_mode=True
    until a downstream in-body collaborator raises HTTP 418."""
    from main import app
    from routers import writing_student as ws

    endpoint, patches, send = _running_work_cases()[case_id]
    prev_perm = app.dependency_overrides.get(ws.require_writing_permission)
    prev_curr = app.dependency_overrides.get(ws.get_current_student)
    app.dependency_overrides[ws.require_writing_permission] = lambda: RUNNING_STUDENT
    app.dependency_overrides[ws.get_current_student] = lambda: RUNNING_STUDENT
    try:
        with _flag(True):
            r = _run(patches, lambda: send(client))
    finally:
        if prev_perm is None:
            app.dependency_overrides.pop(ws.require_writing_permission, None)
        else:
            app.dependency_overrides[ws.require_writing_permission] = prev_perm
        if prev_curr is None:
            app.dependency_overrides.pop(ws.get_current_student, None)
        else:
            app.dependency_overrides[ws.get_current_student] = prev_curr

    _not_maintenance(r)
    assert r.status_code == 418, f"{case_id} ({endpoint.__qualname__}): {r.status_code} {r.text}"
    assert r.json()["detail"] == "reached-after-guard"


def test_grading_router_routes_are_all_covered_by_running_work_cases():
    """Every route mounted on grading.router must be covered in RUNNING_WORK_CASE_IDS."""
    from routers import grading

    cases = _running_work_cases()
    assert set(RUNNING_WORK_CASE_IDS) == set(cases)
    covered = {cases[case_id][0] for case_id in RUNNING_WORK_CASE_IDS}
    mounted = {route.endpoint for route in grading.router.routes if getattr(route, "endpoint", None)}
    assert mounted and mounted <= covered


# ---------------------------------------------------------------------------
# Quiz: POST /api/quiz/sessions (self-practice vs Course run)
# ---------------------------------------------------------------------------

def _quiz_patches(area: str, item):
    from routers import quiz
    from services import quiz_service
    return [
        patch.object(quiz, "get_supabase_user", AsyncMock(return_value=USER)),
        patch.object(quiz_service, "_bank_meta_or_404", lambda *_a, **_k: {"id": TEST_ID, "skill_area": area}),
        patch.object(quiz_service.grammar_quiz_session, "is_managed", lambda *_: False),
        patch.object(quiz_service.grammar_quiz_session, "validate_bank_policy", lambda *_: None),
        patch.object(quiz_service, "_assignment_item_for", lambda *_a, **_k: item),
        # first call after the Course guard
        patch.object(quiz_service, "course_completion_mode", _sentinel),
        # self-practice: first call after the guard; Course runs read the resume BEFORE their guard
        patch.object(quiz_service, "get_resume", _sentinel if area != "course" else (lambda **_k: {})),
    ]


def _post_quiz_start(client):
    return client.post("/api/quiz/sessions", headers=AUTH, json={"bank_id": TEST_ID})


def test_self_practice_quiz_session_is_new_work(client):
    with _flag(True):
        _assert_maintenance(_run(_quiz_patches("vocab", None), lambda: _post_quiz_start(client)))


def test_quiz_self_practice_flag_off_is_unchanged(client):
    with _flag(False):
        r = _run(_quiz_patches("vocab", None), lambda: _post_quiz_start(client))
    assert r.status_code == 418, r.text


def test_first_run_of_a_course_assignment_is_new_work(client):
    with _flag(True):
        _assert_maintenance(_run(_quiz_patches("course", {"id": "item-1", "opened_at": None}), lambda: _post_quiz_start(client)))


def test_course_assignment_already_opened_keeps_running(client):
    with _flag(True):
        r = _run(_quiz_patches("course", {"id": "item-1", "opened_at": "2026-12-01T08:00:00Z"}), lambda: _post_quiz_start(client))
    assert r.status_code == 418, r.text


# The shared timed-session boundary: also reached by the bank read (GET /api/quiz/banks/{id}
# ?class_item=...), which anchors an unopened assignment's clock and creates its first session.

class _RpcReached(BaseException):
    """Not an Exception: the code under test wraps the RPC in `except Exception`."""


class _RpcSpy:
    def __init__(self):
        self.calls = []

    def rpc(self, name, params):
        self.calls.append(name)
        raise _RpcReached()


def _ensure_timed(item, spy):
    from fastapi import HTTPException
    from services import quiz_service
    with patch.object(quiz_service, "assignment_timer_state", lambda *_a, **_k: {"is_timed": True}), \
            patch.object(quiz_service, "archive_lane_refuses", lambda *_a, **_k: False), \
            patch.object(quiz_service, "supabase_admin", spy):
        try:
            quiz_service._ensure_timed_course_session(
                item, user_id=USER["id"], bank_id=TEST_ID, code="c", allow_expired_existing=True)
        except HTTPException as exc:
            return exc
        except _RpcReached:
            return None
    raise AssertionError("expected an exception")


def test_bank_read_of_an_unopened_timed_assignment_is_blocked_before_the_clock_starts():
    spy = _RpcSpy()
    with _flag(True):
        exc = _ensure_timed({"id": "item-1", "opened_at": None}, spy)
    assert exc is not None and exc.status_code == 503
    assert exc.detail["code"] == "maintenance"
    assert spy.calls == []          # no session created, no timer started


def test_bank_read_of_an_opened_timed_assignment_keeps_running():
    spy = _RpcSpy()
    with _flag(True):
        assert _ensure_timed({"id": "item-1", "opened_at": "2026-12-01T08:00:00Z"}, spy) is None
    assert spy.calls == ["quiz_start_timed_course_session"]


def test_bank_read_of_an_unopened_timed_assignment_flag_off_is_unchanged():
    spy = _RpcSpy()
    with _flag(False):
        assert _ensure_timed({"id": "item-1", "opened_at": None}, spy) is None
    assert spy.calls == ["quiz_start_timed_course_session"]


# ---------------------------------------------------------------------------
# H59: the Course bank read and POST /api/quiz/course/full-retry, through the real routes
# ---------------------------------------------------------------------------

def _now_iso() -> str:
    from datetime import datetime, timezone
    return datetime.now(timezone.utc).isoformat()


class _TimedFake:
    """Just enough Supabase for the real `get_bank_for_play` of a timed Course bank."""

    def __init__(self, *, opened: bool):
        self.rpc_calls: list[tuple[str, dict]] = []
        snapshot = {
            "opened_at": "2026-12-01T09:00:00+00:00",
            "timed_limit_minutes": 30,
            "timed_expires_at": "2999-12-01T09:30:00+00:00",
        }
        self._rows = {
            "quiz_banks": [{"id": TEST_ID, "code": "C1-MIDTERM", "skill_area": "course", "meta": {}}],
            "class_assignment_items": [snapshot],
        }
        self.opened = opened

    def table(self, name):
        rows = self._rows.get(name, [])

        class _Q:
            def __getattr__(_self, _attr):
                return lambda *_a, **_k: _self

            def execute(_self):
                from unittest.mock import MagicMock
                return MagicMock(data=rows)

        return _Q()

    def rpc(self, name, params):
        self.rpc_calls.append((name, params))
        from unittest.mock import MagicMock
        out = MagicMock()
        out.execute.return_value = MagicMock(
            data=[{"timer_started_at": "2026-12-01T09:00:00+00:00",
                   "session_id": "55555555-5555-4555-8555-555555555555"}])
        return out


def _bank_read_patches(fake: _TimedFake):
    from routers import quiz
    from services import quiz_service
    item = {
        "id": "item-timed", "assignment_id": "asg-timed",
        "opened_at": _now_iso() if fake.opened else None,   # inside its 30-minute window
        "due_at": None, "accepting": True, "passed_at": None, "submitted_at": None,
        "mastery": None, "content_config": {"time_limit_minutes": 30},
    }
    return [
        patch.object(quiz, "get_supabase_user", AsyncMock(return_value=USER)),
        patch.object(quiz_service, "supabase_admin", fake),
        patch.object(quiz_service, "_assignment_item_for_review", lambda *_a, **_k: item),
        patch.object(quiz_service, "course_assignment_action_with_session_truth", lambda *_a, **_k: "continue"),
        patch.object(quiz_service, "_bank_questions_for_play", lambda *_a, **_k: ([{"qid": "q-1", "type": "mcq", "prompt": "?"}], None)),
        patch.object(quiz_service, "_word_cards_for", lambda *_a, **_k: {}),
        patch.object(quiz_service, "_attach_article_urls", lambda *_a, **_k: None),
        patch.object(quiz_service, "_resolve_question_audio", lambda *_a, **_k: None),
        patch.object(quiz_service.grammar_quiz_session, "is_managed", lambda *_: False),
        patch.object(quiz_service.grammar_quiz_session, "validate_bank_policy", lambda *_a, **_k: None),
    ]


def _get_bank(client):
    return client.get(f"/api/quiz/banks/{TEST_ID}?class_item=item-timed", headers=AUTH)


def test_bank_read_of_an_opened_timed_assignment_returns_the_bank_while_in_maintenance(client):
    fake = _TimedFake(opened=True)
    with _flag(True):
        r = _run(_bank_read_patches(fake), lambda: _get_bank(client))
    assert r.status_code == 200, r.text
    assert r.json()["questions"], r.text
    assert [name for name, _ in fake.rpc_calls] == ["quiz_start_timed_course_session"]
    assert fake.rpc_calls[0][1]["p_create_if_missing"] is False   # a read never creates the session


def test_bank_read_of_an_unopened_timed_assignment_is_refused_and_starts_nothing(client):
    fake = _TimedFake(opened=False)
    with _flag(True):
        r = _run(_bank_read_patches(fake), lambda: _get_bank(client))
    _assert_maintenance(r)
    assert fake.rpc_calls == []          # no session created, no timer started


def test_bank_read_of_an_unopened_timed_assignment_works_when_the_flag_is_off(client):
    fake = _TimedFake(opened=False)
    with _flag(False):
        r = _run(_bank_read_patches(fake), lambda: _get_bank(client))
    assert r.status_code == 200, r.text
    assert [name for name, _ in fake.rpc_calls] == ["quiz_start_timed_course_session"]


# full-retry only flips `section_attempt_pending` on an assignment whose latest attempt is already
# recorded as `retry_full`: it starts no clock and creates no session (the session that follows goes
# through POST /sessions, which is guarded). So it is running work and stays open in maintenance.

def _full_retry_patches(*, opened: bool = True):
    from routers import quiz
    from services import quiz_service

    item = {
        "id": "item-1", "assignment_id": "asg-1", "updated_at": "2026-12-01T09:00:00+00:00",
        "opened_at": "2026-12-01T08:00:00+00:00" if opened else None, "passed_at": None, "content_config": {},
        "mastery": {"attempts": [{"phase": "run", "completed": True, "pct": 30, "next_action": "retry_full"}]},
    }
    writes: list[dict] = []

    class _Table:
        def update(self, payload):
            writes.append(payload)
            return self

        def __getattr__(self, _attr):
            return lambda *_a, **_k: self

        def execute(self):
            from unittest.mock import MagicMock
            return MagicMock(data=[{"id": "item-1"}])

    class _Db:
        def table(self, _name):
            return _Table()

    patches = [
        patch.object(quiz, "get_supabase_user", AsyncMock(return_value=USER)),
        patch.object(quiz_service, "_assignment_item_for", lambda *_a, **_k: item),
        patch.object(quiz_service, "supabase_admin", _Db()),
    ]
    return patches, writes


def _post_full_retry(client):
    return client.post("/api/quiz/course/full-retry", headers=AUTH, json={"bank_id": TEST_ID, "class_item": "item-1"})


@pytest.mark.parametrize("opened", [True, False])
def test_course_full_retry_only_flips_the_pending_flag_so_it_stays_open_in_maintenance(client, opened):
    patches, writes = _full_retry_patches(opened=opened)
    with _flag(True):
        r = _run(patches, lambda: _post_full_retry(client))
    assert r.status_code == 200, r.text
    assert r.json() == {"ok": True, "item_id": "item-1", "attempt_no": 2, "already_started": False}
    assert writes and writes[0]["mastery"]["section_attempt_pending"] is True


def test_course_full_retry_flag_off_is_unchanged(client):
    patches, _ = _full_retry_patches()
    with _flag(False):
        r = _run(patches, lambda: _post_full_retry(client))
    assert r.status_code == 200, r.text
    assert r.json()["attempt_no"] == 2


# ---------------------------------------------------------------------------
# Mock exam: POST /api/mock-exams/{code}/sittings (new sitting vs resume)
# ---------------------------------------------------------------------------

def _mock_sitting_patches(existing):
    from routers import mock_exams
    from services import mock_exam_service as svc
    db = _FakeDb({"mock_exam_sittings": existing})

    class _Chain(_FakeTable):
        @property
        def not_(self): return self
        def in_(self, *_a, **_k): return self

    class _MockDb(_FakeDb):
        def table(self, name):
            return _Chain(self._tables.get(name, []))

    return [
        patch.object(mock_exams, "get_supabase_user", AsyncMock(return_value=USER)),
        patch.object(svc, "get_published_exam", lambda code: {"id": "exam-1"}),
        patch.object(svc, "supabase_admin", _MockDb({"mock_exam_sittings": existing})),
        patch.object(svc, "_audience_gate", _sentinel),  # first call after the guard
    ]


def test_new_mock_sitting_is_new_work(client):
    with _flag(True):
        r = _run(_mock_sitting_patches([]), lambda: client.post("/api/mock-exams/MOCK1/sittings", headers=AUTH))
    _assert_maintenance(r)


def test_mid_exam_learner_resumes_their_sitting_during_maintenance(client):
    row = {"id": "sit-1", "status": "lrw_in_progress", "assigned_skills": ["listening", "reading", "writing"]}
    with _flag(True):
        r = _run(_mock_sitting_patches([row]), lambda: client.post("/api/mock-exams/MOCK1/sittings", headers=AUTH))
    assert r.status_code == 200, r.text
    assert r.json()["created"] is False


def test_new_mock_sitting_flag_off_is_unchanged(client):
    # The router maps the downstream sentinel to its own 400; what matters is that it was
    # reached (the guard did not stop the request) and that no maintenance answer came back.
    with _flag(False):
        r = _run(_mock_sitting_patches([]), lambda: client.post("/api/mock-exams/MOCK1/sittings", headers=AUTH))
    assert r.status_code == 400 and "reached-after-guard" in r.text, r.text
    _not_maintenance(r)


# ---------------------------------------------------------------------------
# The flag read never runs on the event loop (cold cache, REAL runtime_flags.is_enabled)
# ---------------------------------------------------------------------------

def test_uncached_flag_and_resume_lookups_run_off_the_event_loop(client):
    """A cold or expired flag cache makes ``is_enabled`` do a synchronous database read, and a
    resume predicate does another. At an ``async def`` handler both must run in the worker pool:
    on the event loop they would stall every request on the worker while the database is slow."""
    import asyncio
    from types import SimpleNamespace
    from routers import writing_student as ws

    seen: dict[str, bool] = {}

    def on_event_loop() -> bool:
        try:
            asyncio.get_running_loop()
            return True
        except RuntimeError:
            return False

    class _Query:
        def execute(self):
            seen["flag_read_on_loop"] = on_event_loop()
            return SimpleNamespace(data=[{"enabled": True}])

    def flag_query(_key):
        return lambda _db: _Query()

    def resume_probe(*_a):
        seen["resume_read_on_loop"] = on_event_loop()
        return False

    runtime_flags.clear_cache()
    try:
        with patch.object(runtime_flags, "_flag_query", flag_query), \
                patch.object(runtime_flags, "_stored", lambda res: res.data[0]["enabled"]), \
                patch.object(ws, "_writing_assignment_started", resume_probe):
            from main import app
            app.dependency_overrides[ws.require_writing_permission] = lambda: STUDENT
            try:
                r = _run(_writing_admission_patches(started=False)[:1] + [
                    patch.object(ws, "_writing_assignment_started", resume_probe)],
                    lambda: client.post(f"/api/writing/my-assignments/{ASSIGNMENT_ID}/admissions", headers=AUTH,
                                        json={"protocol": "admission-v1", "launch_nonce": TEST_ID}))
            finally:
                app.dependency_overrides.pop(ws.require_writing_permission, None)
    finally:
        runtime_flags.clear_cache()
    _assert_maintenance(r)
    assert seen == {"flag_read_on_loop": False, "resume_read_on_loop": False}


# ---------------------------------------------------------------------------
# Vocabulary sets and D1 exercises
# ---------------------------------------------------------------------------

def test_vocabulary_set_new_session_is_new_work_but_a_replay_of_the_same_client_id_is_not(client):
    from routers import vocabulary_sets as vs
    set_id = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
    body = {"client_id": TEST_ID, "mode": "learn"}
    saved = {"id": TEST_ID, "user_id": USER["id"], "set_id": set_id, "start_payload": {"client_id": TEST_ID, "mode": "learn", "review_only": False}}

    def post(existing):
        patches = [
            patch.object(vs, "get_supabase_user", AsyncMock(return_value=USER)),
            patch.object(vs.svc, "get_set", lambda *_a, **_k: {"published_revision": 1}),
            patch.object(vs, "db", _FakeDb({"vocabulary_set_sessions": existing})),
            patch.object(vs.svc, "session_out", lambda row: {"id": row["id"], "set_id": row["set_id"], "title": "t", "revision": 1, "mode": "learn",
                                                  "items": [], "answers": [], "completed": False}),
            patch.object(vs.svc, "revision", _sentinel),  # first call after the guard
        ]
        return _run(patches, lambda: client.post(f"/api/vocabulary-sets/{set_id}/sessions", headers=AUTH, json=body))

    with _flag(True):
        _assert_maintenance(post([]))
        replay = post([saved])
    assert replay.status_code == 200 and replay.json()["id"] == TEST_ID, replay.text
    with _flag(False):
        assert post([]).status_code == 418


def test_d1_exercise_session_is_new_work(client):
    from routers import exercises
    def post():
        patches = [
            patch.object(exercises, "get_supabase_user", AsyncMock(return_value=USER)),
            patch.object(exercises, "_require_d1_enabled", lambda *_: None),
            patch.object(exercises, "_user_sb", _sentinel),  # first call after the guard
        ]
        return _run(patches, lambda: client.post("/api/exercises/d1/sessions", headers=AUTH, json={"size": 5}))
    with _flag(True):
        _assert_maintenance(post())
    with _flag(False):
        assert post().status_code == 418


# ---------------------------------------------------------------------------
# The guard itself: fail open, and the resume predicates' real queries
# ---------------------------------------------------------------------------

def test_guard_lets_the_request_through_when_the_flag_cannot_be_read():
    runtime_flags.clear_cache()
    def boom(_key):
        raise RuntimeError("database down")
    try:
        with patch.object(runtime_flags, "_flag_query", boom):
            assert maintenance_guard.in_maintenance() is False
            maintenance_guard.block_new_work()  # does not raise
            maintenance_guard.block_new_work_unless_resuming(lambda: False)
    finally:
        runtime_flags.clear_cache()


def test_guard_lets_the_request_through_when_the_resume_predicate_fails():
    def broken():
        raise RuntimeError("lookup failed")
    with _flag(True):
        maintenance_guard.block_new_work_unless_resuming(broken)  # fail open: does not raise
        with pytest.raises(HTTPException) as refused:
            maintenance_guard.block_new_work_unless_resuming(lambda: False)
    assert refused.value.status_code == 503 and refused.value.headers["Retry-After"] == "300"


def test_resume_predicate_is_not_evaluated_while_the_flag_is_off():
    def never():
        raise AssertionError("must not run with the flag off")
    with _flag(False):
        maintenance_guard.block_new_work_unless_resuming(never)


def test_resume_predicates_read_the_right_rows():
    from routers import writing_student as ws
    from routers.listening import attempts
    with patch.object(ws, "supabase_admin", _FakeDb({"writing_assignments": [{"started_at": "2026-12-01T08:00:00Z"}]})):
        assert ws._writing_assignment_started("stu-1", ASSIGNMENT_ID) is True
    with patch.object(ws, "supabase_admin", _FakeDb({"writing_assignments": [{"started_at": None}]})):
        assert ws._writing_assignment_started("stu-1", ASSIGNMENT_ID) is False
    with patch.object(ws, "supabase_admin", _FakeDb({"writing_assignments": []})):
        assert ws._writing_assignment_started("stu-1", ASSIGNMENT_ID) is False


class _RecordingDb:
    """Records every filter a predicate applies, so a test can pin WHICH rows it counts."""

    def __init__(self, rows):
        self.calls: list[tuple] = []
        self._rows = rows

    def table(self, name):
        self.calls.append(("table", name))
        return self

    def __getattr__(self, method):
        def record(*args, **_kwargs):
            self.calls.append((method, *args))
            return self
        return record

    def execute(self):
        from types import SimpleNamespace
        return SimpleNamespace(data=self._rows)


def test_listening_resume_predicates_match_the_canonical_acquisition_filters():
    """Migration 295 resumes only a standalone, unexpired, report-only in_progress row and replaces an
    expired one; migration 376 keeps one standalone row per learner and test whatever its status."""
    from routers.listening import attempts
    db = _RecordingDb([{"id": "a"}])
    with patch.object(attempts, "supabase_admin", db):
        assert attempts._has_resumable_programme_attempt(USER["id"], TEST_ID) is True
    filters = {call[:3] for call in db.calls if call[0] in ("eq", "is_")}
    assert {("eq", "user_id", USER["id"]), ("eq", "test_id", TEST_ID), ("eq", "status", "in_progress"),
            ("eq", "scoring_policy", "report_only"), ("is_", "class_assignment_item_id", "null"),
            ("is_", "sitting_id", "null")} <= filters
    assert any(call[:2] == ("gt", "resume_expires_at") for call in db.calls)  # an expired row is NOT a resume

    db = _RecordingDb([])
    with patch.object(attempts, "supabase_admin", db):
        assert attempts._has_blackeye_attempt(USER["id"], TEST_ID) is False
    filters = {call[:3] for call in db.calls if call[0] in ("eq", "is_")}
    assert {("eq", "user_id", USER["id"]), ("eq", "test_id", TEST_ID),
            ("is_", "class_assignment_item_id", "null"), ("is_", "sitting_id", "null")} <= filters
    assert not any(call[:2] == ("eq", "status") for call in db.calls)  # a submitted row is returned, not recreated


def test_writing_and_session_resume_predicates_filter_by_owner():
    from routers import sessions, writing_student as ws
    db = _RecordingDb([{"started_at": "2026-12-01T08:00:00Z"}])
    with patch.object(ws, "supabase_admin", db):
        assert ws._writing_assignment_started("stu-1", ASSIGNMENT_ID) is True
    assert ("eq", "student_id", "stu-1") in {call[:3] for call in db.calls}
    assert ("eq", "id", ASSIGNMENT_ID) in {call[:3] for call in db.calls}
    db = _RecordingDb([])
    with patch.object(sessions, "supabase_admin", db):
        assert sessions._owned_session_exists(USER["id"], TEST_ID) is False
    assert {("eq", "id", TEST_ID), ("eq", "user_id", USER["id"])} <= {call[:3] for call in db.calls}
