"""Tests for Sprint 19.2 cohort admin views + fan-out.

  • services/cohort_assignment_service.fan_out_assignment — multi-prompt,
    grouping, allow+warn (W-ASSIGN: re-giving in a new Buổi is allowed)
  • routers/admin_writing_cohorts — list aggregation, matrix, auth
  • POST /admin/writing/assignments/fan-out — auth, empty-cohort, happy

Auth + supabase patched (no real DB). For the multi-query cohort
endpoints a tiny chain-router stands in for supabase-py: every chained
call returns self, .execute() returns the canned data for that table.
"""

from __future__ import annotations

import re
import uuid
from unittest.mock import AsyncMock, MagicMock, patch

from fastapi.testclient import TestClient

from routers.admin_writing_cohorts import _cell_status, _column_key, _is_overdue
from services.cohort_assignment_service import fan_out_assignment


def _client() -> TestClient:
    from main import app
    return TestClient(app)


_ADMIN_AUTH = {"Authorization": "Bearer fake.admin.jwt"}
_ADMIN_USER = {"id": "00000000-0000-0000-0000-00000000aaaa", "email": "admin@x"}


# ── chain-router mock ─────────────────────────────────────────────────


class _Chain:
    """Every supabase-py builder call (.select/.eq/.in_/.order/.limit)
    returns self; .execute() returns MagicMock(data=<canned>)."""
    def __init__(self, data):
        self._data = data

    def __getattr__(self, name):
        if name == "execute":
            return lambda: MagicMock(data=self._data)
        return lambda *a, **k: self


def _db(table_map: dict) -> MagicMock:
    db = MagicMock()
    # GV-1a: the band-map read goes through the writing_feedback_current view;
    # for single-version test data it == the base table.
    db.table.side_effect = lambda name: _Chain(
        table_map.get("writing_feedback" if name == "writing_feedback_current" else name, []))
    return db


# ── _cell_status (pure) ───────────────────────────────────────────────


def test_cell_status_derivation():
    # essay present → its status; flagged wins.
    assert _cell_status({"status": "submitted"}, {"status": "delivered", "is_flagged": True}) == "flagged"
    assert _cell_status({"status": "submitted"}, {"status": "grading", "is_flagged": False}) == "grading"
    assert _cell_status({"status": "delivered"}, {"status": "delivered", "is_flagged": False}) == "delivered"
    # no essay → not_submitted, unless the assignment was force-delivered.
    assert _cell_status({"status": "pending"}, None) == "not_submitted"
    assert _cell_status({"status": "delivered"}, None) == "delivered"


def test_column_identity_separates_repeated_prompt_gives():
    prompt = "p1"
    first = {"id": "a1", "prompt_id": prompt, "assignment_group_id": "g1"}
    second = {"id": "a2", "prompt_id": prompt, "assignment_group_id": "g2"}
    assert _column_key(first) == "group:g1:prompt:p1"
    assert _column_key(second) == "group:g2:prompt:p1"
    assert _column_key(first) != _column_key(second)
    assert _column_key({"id": "legacy-a", "prompt_id": prompt}) == "legacy:legacy-a"


def test_overdue_parses_equivalent_timezone_formats():
    from datetime import datetime, timezone
    now = datetime(2026, 8, 13, 12, 0, tzinfo=timezone.utc)
    assert _is_overdue("2026-08-13T18:00:00+07:00", now) is True
    assert _is_overdue("2026-08-13T20:00:00+07:00", now) is False
    assert _is_overdue("not-a-date", now) is False


def test_flagged_delivered_essay_is_not_counted_overdue():
    assignment = {"status": "submitted"}
    essay = {"status": "delivered", "is_flagged": True}
    assert _cell_status(assignment, essay) == "flagged"


# ── fan-out service (idempotency) ─────────────────────────────────────


def _fanout_db(student_ids, already_ids, created_rows):
    """Build a db where students→student_ids (select.eq chain), the
    existing-overlap check→already_ids (select.in_.in_ chain), and the
    insert→created_rows."""
    db = MagicMock()
    students_chain = db.table.return_value.select.return_value.eq.return_value
    students_chain.execute.return_value = MagicMock(data=[{"id": s} for s in student_ids])
    existing_chain = db.table.return_value.select.return_value.in_.return_value.in_.return_value
    existing_chain.execute.return_value = MagicMock(data=[{"student_id": s} for s in already_ids])
    insert_chain = db.table.return_value.insert.return_value
    insert_chain.execute.return_value = MagicMock(data=created_rows)
    return db


def test_fanout_creates_for_all_students():
    db = _fanout_db(["s1", "s2", "s3"], [], [{"id": "a1"}, {"id": "a2"}, {"id": "a3"}])
    cohort_id = uuid.uuid4()
    r = fan_out_assignment(db, prompt_ids=[uuid.uuid4()], cohort_id=cohort_id, assigned_by="admin")
    assert r["student_count"] == 3
    assert r["created_count"] == 3
    assert r["duplicates_warning"] == []
    assert r["group_id"] is not None
    assert len(r["assignment_ids"]) == 3
    sent = db.table.return_value.insert.call_args[0][0]
    assert {row["cohort_id"] for row in sent} == {str(cohort_id)}


def test_fanout_allow_and_warn_when_student_already_has_a_prompt():
    # W-ASSIGN: re-giving is ALLOWED (a new Buổi) — s1 already had it → still
    # created, just surfaced in duplicates_warning (no skip).
    db = _fanout_db(["s1", "s2"], ["s1"], [{"id": "a1"}, {"id": "a2"}])
    r = fan_out_assignment(db, prompt_ids=[uuid.uuid4()], cohort_id=uuid.uuid4(), assigned_by="admin")
    assert r["created_count"] == 2                 # BOTH created — no skip
    assert r["duplicates_warning"] == ["s1"]
    sent = db.table.return_value.insert.call_args[0][0]
    assert len(sent) == 2                           # both students in the payload


def test_fanout_multi_prompt_creates_students_times_prompts_in_one_group():
    db = _fanout_db(["s1", "s2"], [],
                    [{"id": "a1"}, {"id": "a2"}, {"id": "a3"}, {"id": "a4"}])
    r = fan_out_assignment(db, prompt_ids=[uuid.uuid4(), uuid.uuid4()],
                           cohort_id=uuid.uuid4(), assigned_by="admin")
    sent = db.table.return_value.insert.call_args[0][0]
    assert len(sent) == 4                           # 2 students × 2 prompts
    assert len({row["assignment_group_id"] for row in sent}) == 1   # one shared group
    assert r["group_id"] == sent[0]["assignment_group_id"]


def test_fanout_carries_name_and_allow_soft_check():
    db = _fanout_db(["s1"], [], [{"id": "a1"}])
    fan_out_assignment(db, prompt_ids=[uuid.uuid4()], cohort_id=uuid.uuid4(),
                       assigned_by="admin", name="Buổi 5", allow_soft_check=True)
    sent = db.table.return_value.insert.call_args[0][0]
    assert sent[0]["name"] == "Buổi 5"
    assert sent[0]["allow_soft_check"] is True


def test_fanout_empty_cohort_creates_nothing():
    db = _fanout_db([], [], [])
    r = fan_out_assignment(db, prompt_ids=[uuid.uuid4()], cohort_id=uuid.uuid4(), assigned_by="admin")
    assert r["student_count"] == 0
    assert r["created_count"] == 0
    assert r["group_id"] is None
    db.table.return_value.insert.assert_not_called()


# ── Auth gates ────────────────────────────────────────────────────────


def test_cohort_list_requires_auth():
    assert _client().get("/admin/writing/cohorts").status_code == 401


def test_cohort_detail_requires_auth():
    assert _client().get(f"/admin/writing/cohorts/{uuid.uuid4()}").status_code == 401


def test_fanout_endpoint_requires_auth():
    body = {"request_id": str(uuid.uuid4()), "prompt_id": str(uuid.uuid4()),
            "cohort_id": str(uuid.uuid4())}
    assert _client().post("/admin/writing/assignments/fan-out", json=body).status_code == 401


# ── Cohort list aggregation ───────────────────────────────────────────


def test_cohort_list_aggregates_activity():
    table_map = {
        "cohorts": [{"id": "c1", "name": "Lớp A"}, {"id": "c2", "name": "Lớp B"}],
        "students": [
            {"id": "s1", "cohort_id": "c1"}, {"id": "s2", "cohort_id": "c1"},
            {"id": "s3", "cohort_id": "c2"},
        ],
        "writing_assignments": [
            {"student_id": "s1", "essay_id": "e1", "status": "submitted"},   # pending essay
            {"student_id": "s2", "essay_id": "e2", "status": "delivered"},   # delivered
            {"student_id": "s3", "essay_id": None, "status": "pending"},     # not submitted
        ],
        "writing_essays": [
            {"id": "e1", "status": "submitted", "is_flagged": False},
            {"id": "e2", "status": "delivered", "is_flagged": False},
        ],
    }
    with patch("routers.admin_writing_cohorts.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing_cohorts.supabase_admin", _db(table_map)):
        r = _client().get("/admin/writing/cohorts", headers=_ADMIN_AUTH)
    assert r.status_code == 200
    cohorts = {c["id"]: c for c in r.json()["cohorts"]}
    assert cohorts["c1"]["student_count"] == 2
    assert cohorts["c1"]["essays_pending"] == 1      # e1 submitted
    assert cohorts["c1"]["essays_delivered"] == 1    # e2 delivered
    assert cohorts["c2"]["student_count"] == 1
    assert cohorts["c2"]["active_assignments"] == 1  # not_submitted counts as active


def test_cohort_list_uses_writing_origin_for_a_two_class_student():
    table_map = {
        "cohorts": [{"id": "c1", "name": "Lớp A"}, {"id": "c2", "name": "Lớp B"}],
        "student_cohort_memberships": [
            {"id": "m1", "student_id": "s1", "cohort_id": "c1", "is_active": True},
            {"id": "m2", "student_id": "s1", "cohort_id": "c2", "is_active": True},
        ],
        "writing_assignments": [
            {"student_id": "s1", "cohort_id": "c1", "essay_id": None, "status": "pending"},
        ],
    }
    with patch("routers.admin_writing_cohorts.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing_cohorts.supabase_admin", _db(table_map)):
        r = _client().get("/admin/writing/cohorts", headers=_ADMIN_AUTH)
    assert r.status_code == 200
    cohorts = {row["id"]: row for row in r.json()["cohorts"]}
    assert cohorts["c1"]["active_assignments"] == 1
    assert cohorts["c2"]["active_assignments"] == 0


def test_cohort_list_ignores_history_stamped_to_an_archived_origin():
    table_map = {
        "cohorts": [{"id": "active", "name": "Lớp đang học"}],
        "student_cohort_memberships": [
            {"id": "m1", "student_id": "s1", "cohort_id": "active", "is_active": True},
        ],
        "writing_assignments": [
            {"student_id": "s1", "cohort_id": "archived", "essay_id": None,
             "status": "pending"},
        ],
    }
    with patch("routers.admin_writing_cohorts.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing_cohorts.supabase_admin", _db(table_map)):
        response = _client().get("/admin/writing/cohorts", headers=_ADMIN_AUTH)
    assert response.status_code == 200
    assert response.json()["cohorts"][0]["active_assignments"] == 0


class _FilteringChain(_Chain):
    """_Chain that honours .eq() so the cohort-list filter is observable."""
    def __init__(self, data):
        super().__init__(data)
        self.eq_calls: list[tuple] = []

    def __getattr__(self, name):
        if name == "eq":
            def _eq(column, value):
                self.eq_calls.append((column, value))
                self._data = [row for row in self._data if row.get(column) == value]
                return self
            return _eq
        return super().__getattr__(name)


def test_cohort_list_offers_every_active_class_and_only_active_classes():
    """W-10 — the 'Theo lớp' picker reads this list. Every active class is
    offered whoever created it, whichever course it belongs to and whether or
    not it has members yet; an archived class (is_active=false) is not, even
    when it still has members and Writing history."""
    cohort_rows = [
        {"id": "admin-c2", "name": "E2E VOCABSETS-0020", "is_active": True,
         "created_by": "admin-1", "course_id": "course-2"},
        {"id": "teacher-c1", "name": "Lớp giảng viên", "is_active": True,
         "created_by": "admin-teacher", "course_id": "course-1"},
        {"id": "empty", "name": "Lớp mới", "is_active": True,
         "created_by": "admin-1", "course_id": None},
        {"id": "archived", "name": "QA Course 1 Resume 20261010", "is_active": False,
         "created_by": "admin-teacher", "course_id": "course-1"},
    ]
    cohorts_chain = _FilteringChain(cohort_rows)
    table_map = {
        "student_cohort_memberships": [
            {"id": "m1", "student_id": "s1", "cohort_id": "admin-c2", "is_active": True},
            {"id": "m2", "student_id": "s2", "cohort_id": "teacher-c1", "is_active": True},
        ],
        "writing_assignments": [
            {"student_id": "s1", "cohort_id": "archived", "essay_id": None, "status": "pending"},
        ],
    }
    db = _db(table_map)
    db.table.side_effect = lambda name: (
        cohorts_chain if name == "cohorts" else _Chain(table_map.get(name, [])))
    with patch("routers.admin_writing_cohorts.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing_cohorts.supabase_admin", db):
        response = _client().get("/admin/writing/cohorts", headers=_ADMIN_AUTH)
    assert response.status_code == 200
    assert cohorts_chain.eq_calls == [("is_active", True)]   # no owner/course/member filter
    listed = {row["id"]: row for row in response.json()["cohorts"]}
    assert set(listed) == {"admin-c2", "teacher-c1", "empty"}
    assert listed["empty"]["student_count"] == 0


# ── Cohort detail matrix ──────────────────────────────────────────────


def test_cohort_detail_builds_matrix():
    table_map = {
        "cohorts": [{"id": "c1", "name": "Lớp A"}],
        "students": [
            {"id": "s1", "full_name": "An", "student_code": "A1"},
            {"id": "s2", "full_name": "Bình", "student_code": "B1"},
        ],
        "writing_assignments": [
            {"id": "a1", "student_id": "s1", "prompt_id": "p1", "essay_id": "e1",
             "status": "submitted", "deadline": None, "created_at": "2026-01-01", "updated_at": "2026-01-02",
             "assignment_group_id": "g1", "name": "Buổi 1"},
            {"id": "a2", "student_id": "s2", "prompt_id": "p1", "essay_id": None,
             "status": "pending", "deadline": None, "created_at": "2026-01-01", "updated_at": "2026-01-01",
             "assignment_group_id": "g1", "name": "Buổi 1"},
        ],
        "writing_prompts": [{"id": "p1", "title": "Đề 1", "task_type": "task_2"}],
        "writing_essays": [{"id": "e1", "status": "delivered", "is_flagged": False}],
        # Band lives on writing_feedback (essay_id UNIQUE), NOT writing_essays.
        "writing_feedback": [{"essay_id": "e1", "overall_band_score": 7.0}],
    }
    cid = "11111111-1111-1111-1111-111111111111"  # path needs a valid UUID
    with patch("routers.admin_writing_cohorts.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing_cohorts.supabase_admin", _db(table_map)):
        r = _client().get("/admin/writing/cohorts/" + cid, headers=_ADMIN_AUTH)
    assert r.status_code == 200
    data = r.json()
    assert data["cohort"]["student_count"] == 2
    assert [c["id"] for c in data["assignments"]] == ["group:g1:prompt:p1"]
    # s1 has a delivered essay; s2 hasn't submitted.
    assert data["matrix"]["s1"]["group:g1:prompt:p1"]["status"] == "delivered"
    assert data["matrix"]["s1"]["group:g1:prompt:p1"]["band"] == 7.0   # sourced from writing_feedback
    assert data["matrix"]["s2"]["group:g1:prompt:p1"]["status"] == "not_submitted"
    assert data["stats"]["essays_delivered"] == 1


def test_cohort_detail_keeps_same_prompt_in_two_gives():
    table_map = {
        "cohorts": [{"id": "c1", "name": "Lớp A"}],
        "students": [{"id": "s1", "full_name": "An", "student_code": "A1"}],
        "writing_assignments": [
            {"id": "a1", "student_id": "s1", "prompt_id": "p1", "essay_id": None,
             "status": "pending", "deadline": None, "created_at": "2026-01-01", "updated_at": "2026-01-01", "assignment_group_id": "g1", "name": "Buổi 1"},
            {"id": "a2", "student_id": "s1", "prompt_id": "p1", "essay_id": None,
             "status": "pending", "deadline": None, "created_at": "2026-02-01", "updated_at": "2026-02-01", "assignment_group_id": "g2", "name": "Buổi 2"},
        ],
        "writing_prompts": [{"id": "p1", "title": "Đề dùng lại", "task_type": "task2"}],
    }
    cid = "11111111-1111-1111-1111-111111111111"
    with patch("routers.admin_writing_cohorts.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing_cohorts.supabase_admin", _db(table_map)):
        r = _client().get("/admin/writing/cohorts/" + cid, headers=_ADMIN_AUTH)
    assert r.status_code == 200
    data = r.json()
    assert [column["name"] for column in data["assignments"]] == ["Buổi 1", "Buổi 2"]
    assert set(data["matrix"]["s1"]) == {"group:g1:prompt:p1", "group:g2:prompt:p1"}


def test_cohort_essay_selects_never_reference_overall_band_score():
    """Regression (Bug 1, the 500): overall_band_score is a writing_feedback
    column, never on writing_essays. The canned-data mocks can't catch a bad
    column, so pin the corrected query shape at the source: no writing_essays
    SELECT may project overall_band_score, and the band must be fetched from
    writing_feedback."""
    import inspect
    import routers.admin_writing_cohorts as mod

    src = inspect.getsource(mod)
    # Every writing_essays projection in this module.
    essay_selects = re.findall(
        r'table\(\s*["\']writing_essays["\']\s*\)\s*\.select\(\s*["\']([^"\']+)["\']',
        src,
    )
    assert essay_selects, "expected writing_essays selects to be present"
    for cols in essay_selects:
        assert "overall_band_score" not in cols, (
            f"writing_essays select must NOT project overall_band_score: {cols!r}"
        )
    # Band is sourced from the feedback table/view (GV-1a: the current-version
    # view writing_feedback_current; still NOT from writing_essays).
    assert re.search(
        r'table\(\s*["\']writing_feedback(?:_current)?["\']\s*\)\s*\.select\(\s*["\'][^"\']*overall_band_score',
        src,
    ), "band must be fetched from writing_feedback(_current)"


def test_cohort_detail_missing_cohort_404():
    with patch("routers.admin_writing_cohorts.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing_cohorts.supabase_admin", _db({"cohorts": []})):
        r = _client().get(f"/admin/writing/cohorts/{uuid.uuid4()}", headers=_ADMIN_AUTH)
    assert r.status_code == 404


# ── Fan-out endpoint ──────────────────────────────────────────────────


def test_fanout_endpoint_empty_cohort_400():
    db = MagicMock()
    with patch("routers.admin_writing_assignments.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing_assignments.supabase_admin", db), \
         patch("routers.admin_writing_assignments._read_assignment_request_receipt", return_value=None), \
         patch("routers.admin_writing_assignments.active_student_ids_for_cohort", return_value=[]):
        r = _client().post("/admin/writing/assignments/fan-out",
                           json={"request_id": str(uuid.uuid4()), "prompt_id": str(uuid.uuid4()),
                                 "cohort_id": str(uuid.uuid4())},
                           headers=_ADMIN_AUTH)
    assert r.status_code == 400
    db.rpc.assert_not_called()


def test_fanout_endpoint_happy_returns_counts():
    receipt = {"student_count": 3, "created_count": 3, "assignment_ids": ["a1", "a2", "a3"],
               "group_id": "g1", "duplicates_warning": [], "replayed": False}
    db = MagicMock()
    db.rpc.return_value.execute.return_value = MagicMock(data=receipt)
    with patch("routers.admin_writing_assignments.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing_assignments.supabase_admin", db), \
         patch("routers.admin_writing_assignments._read_assignment_request_receipt", return_value=None), \
         patch("routers.admin_writing_assignments.active_student_ids_for_cohort",
               return_value=["s1", "s2", "s3"]):
        r = _client().post("/admin/writing/assignments/fan-out",
                           json={"request_id": str(uuid.uuid4()), "prompt_id": str(uuid.uuid4()),
                                 "cohort_id": str(uuid.uuid4())},
                           headers=_ADMIN_AUTH)
    assert r.status_code == 201
    assert r.json()["student_count"] == 3
    assert r.json()["created_count"] == 3
    # assigned_by stamped from the auth context.
    assert db.rpc.call_args.args[1]["p_assigned_by"] == _ADMIN_USER["id"]


# ── Mục 1340 (D-1787): hide band of blind-graded mock essays ──────────


def _cohort_student_essays_request(
    essays: list[dict],
    feedback: list[dict],
    *,
    fail_is_self_practice_once: bool = False,
):
    """Build a db mock serving /admin/writing/cohorts/{cid}/students/{sid}/essays."""
    seen = {"essay_calls": 0, "selects": []}

    class _EssayChain(_Chain):
        def __getattr__(self, name):
            if name == "select":
                def _select(cols, *a, **k):
                    seen["selects"].append(cols)
                    return self
                return _select
            if name == "execute":
                def _execute():
                    seen["essay_calls"] += 1
                    if fail_is_self_practice_once and seen["essay_calls"] == 1:
                        raise Exception('column writing_essays.is_self_practice does not exist')
                    return MagicMock(data=[dict(row) for row in essays])
                return _execute
            return lambda *a, **k: self

    db = MagicMock()
    db.table.side_effect = lambda name: (
        _EssayChain(essays)
        if name == "writing_essays"
        else _Chain(feedback if name in ("writing_feedback", "writing_feedback_current") else [])
    )
    return db, seen


def test_cohort_student_essays_blind_flag_on_hides_only_graded_mock():
    essays = [
        {"id": "e-mock-graded", "task_type": "task2", "status": "graded", "is_flagged": False,
         "created_at": "2026-12-20T00:00:00Z", "sitting_id": "sit-1"},
        {"id": "e-mock-reviewed", "task_type": "task2", "status": "reviewed", "is_flagged": False,
         "created_at": "2026-12-19T00:00:00Z", "sitting_id": "sit-1"},
        {"id": "e-practice-graded", "task_type": "task2", "status": "graded", "is_flagged": False,
         "created_at": "2026-12-18T00:00:00Z", "sitting_id": None},
    ]
    feedback = [
        {"essay_id": "e-mock-graded", "overall_band_score": 6.5},
        {"essay_id": "e-mock-reviewed", "overall_band_score": 7.0},
        {"essay_id": "e-practice-graded", "overall_band_score": 6.0},
    ]
    db, seen = _cohort_student_essays_request(essays, feedback)
    cid, sid = uuid.uuid4(), uuid.uuid4()
    with patch("routers.admin_writing_cohorts.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing_cohorts.supabase_admin", db), \
         patch("routers.admin_writing_cohorts.student_is_active_in_cohort", return_value=True), \
         patch("services.essay_service.is_mock_blind_trial_active", return_value=True) as mock_blind:
        r = _client().get(f"/admin/writing/cohorts/{cid}/students/{sid}/essays", headers=_ADMIN_AUTH)
    assert r.status_code == 200
    assert mock_blind.call_count == 1
    assert "sitting_id" in seen["selects"][0]
    by_id = {row["id"]: row for row in r.json()["essays"]}
    assert by_id["e-mock-graded"]["overall_band_score"] is None
    assert by_id["e-mock-reviewed"]["overall_band_score"] == 7.0
    assert by_id["e-practice-graded"]["overall_band_score"] == 6.0
    assert all("sitting_id" not in row for row in r.json()["essays"])


def test_cohort_student_essays_blind_flag_off_keeps_band():
    essays = [
        {"id": "e-mock-graded", "task_type": "task2", "status": "graded", "is_flagged": False,
         "created_at": "2026-12-20T00:00:00Z", "sitting_id": "sit-1"},
    ]
    feedback = [{"essay_id": "e-mock-graded", "overall_band_score": 6.5}]
    db, _ = _cohort_student_essays_request(essays, feedback)
    cid, sid = uuid.uuid4(), uuid.uuid4()
    with patch("routers.admin_writing_cohorts.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing_cohorts.supabase_admin", db), \
         patch("routers.admin_writing_cohorts.student_is_active_in_cohort", return_value=True), \
         patch("services.essay_service.is_mock_blind_trial_active", return_value=False) as mock_blind:
        r = _client().get(f"/admin/writing/cohorts/{cid}/students/{sid}/essays", headers=_ADMIN_AUTH)
    assert r.status_code == 200
    assert mock_blind.call_count == 1
    row = r.json()["essays"][0]
    assert row["overall_band_score"] == 6.5
    assert "sitting_id" not in row


def test_cohort_student_essays_blind_flag_read_error_fails_closed():
    essays = [
        {"id": "e-mock-graded", "task_type": "task2", "status": "graded", "is_flagged": False,
         "created_at": "2026-12-20T00:00:00Z", "sitting_id": "sit-1"},
    ]
    feedback = [{"essay_id": "e-mock-graded", "overall_band_score": 6.5}]
    db, _ = _cohort_student_essays_request(essays, feedback)
    cid, sid = uuid.uuid4(), uuid.uuid4()
    with patch("routers.admin_writing_cohorts.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing_cohorts.supabase_admin", db), \
         patch("routers.admin_writing_cohorts.student_is_active_in_cohort", return_value=True), \
         patch("services.runtime_flags.is_enabled", return_value=True) as mock_flag, \
         patch("services.essay_service.settings.MOCK_WRITING_BLIND_TRIAL_UNTIL", "2099-01-01T00:00:00+00:00"):
        r = _client().get(f"/admin/writing/cohorts/{cid}/students/{sid}/essays", headers=_ADMIN_AUTH)
    assert r.status_code == 200
    # Verify on_error=True fail-closed contract is used by is_mock_blind_trial_active().
    assert mock_flag.call_count == 1
    assert mock_flag.call_args.kwargs.get("on_error") is True
    assert r.json()["essays"][0]["overall_band_score"] is None
    assert "sitting_id" not in r.json()["essays"][0]


def test_cohort_student_essays_no_mock_essay_does_not_read_flag():
    essays = [
        {"id": "e-practice", "task_type": "task2", "status": "graded", "is_flagged": False,
         "created_at": "2026-12-20T00:00:00Z", "sitting_id": None},
        {"id": "e-mock-reviewed", "task_type": "task2", "status": "reviewed", "is_flagged": False,
         "created_at": "2026-12-19T00:00:00Z", "sitting_id": "sit-1"},
    ]
    feedback = [
        {"essay_id": "e-practice", "overall_band_score": 6.0},
        {"essay_id": "e-mock-reviewed", "overall_band_score": 7.0},
    ]
    db, _ = _cohort_student_essays_request(essays, feedback)
    cid, sid = uuid.uuid4(), uuid.uuid4()
    with patch("routers.admin_writing_cohorts.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing_cohorts.supabase_admin", db), \
         patch("routers.admin_writing_cohorts.student_is_active_in_cohort", return_value=True), \
         patch("services.essay_service.is_mock_blind_trial_active") as mock_blind:
        r = _client().get(f"/admin/writing/cohorts/{cid}/students/{sid}/essays", headers=_ADMIN_AUTH)
    assert r.status_code == 200
    mock_blind.assert_not_called()
    by_id = {row["id"]: row for row in r.json()["essays"]}
    assert by_id["e-practice"]["overall_band_score"] == 6.0
    assert by_id["e-mock-reviewed"]["overall_band_score"] == 7.0
    assert all("sitting_id" not in row for row in r.json()["essays"])


def test_cohort_student_essays_missing_column_fallback_also_hides_blind_mock():
    essays = [
        {"id": "e-mock-graded", "task_type": "task2", "status": "graded", "is_flagged": False,
         "created_at": "2026-12-20T00:00:00Z", "sitting_id": "sit-1"},
        {"id": "e-practice-graded", "task_type": "task2", "status": "graded", "is_flagged": False,
         "created_at": "2026-12-18T00:00:00Z", "sitting_id": None},
    ]
    feedback = [
        {"essay_id": "e-mock-graded", "overall_band_score": 6.5},
        {"essay_id": "e-practice-graded", "overall_band_score": 6.0},
    ]
    db, seen = _cohort_student_essays_request(essays, feedback, fail_is_self_practice_once=True)
    cid, sid = uuid.uuid4(), uuid.uuid4()
    with patch("routers.admin_writing_cohorts.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing_cohorts.supabase_admin", db), \
         patch("routers.admin_writing_cohorts.student_is_active_in_cohort", return_value=True), \
         patch("services.essay_service.is_mock_blind_trial_active", return_value=True) as mock_blind:
        r = _client().get(f"/admin/writing/cohorts/{cid}/students/{sid}/essays", headers=_ADMIN_AUTH)
    assert r.status_code == 200
    assert seen["essay_calls"] == 2
    assert "sitting_id" in seen["selects"][1]
    assert mock_blind.call_count == 1
    by_id = {row["id"]: row for row in r.json()["essays"]}
    assert by_id["e-mock-graded"]["overall_band_score"] is None
    assert by_id["e-practice-graded"]["overall_band_score"] == 6.0
    assert all("sitting_id" not in row for row in r.json()["essays"])
