"""Behavior tests for Mục 968 · D-1247 (MOCK-LIVE-EDIT-GUARD-1).

Covers every condition of Phản biện (12:55 VN 25/12) + Bản 1.1:
- Level B (status leaving published / decreasing minutes) vs live sittings
  (lrw_in_progress always counts even when active_section='done'; registered
  counts only when active_section in listening/reading/writing; speaking-only
  retake sittings excluded in Python without dropping NULL assigned_skills).
- Level A (paper IDs / skills set) vs active OR worked sittings (any status
  except registered and void), including submitted-but-unpromoted Writing.
- Value comparison (IDs as str, skills as set, reading/writing_minutes None=60).
- Zero sitting-count queries on no-op / rename / increase / reordered skills.
- Guard runs BEFORE fn_set_exam_mode and BEFORE any write (mixed patches atomic).
- LiveEditCheckUnavailableError inherits MockExamError (NOT ValueError) -> 503.
- Router PATCH /admin/mock-exams/{exam_id} maps 409 and 503 with exact messages.
"""

from __future__ import annotations

import asyncio
from types import SimpleNamespace
from unittest.mock import patch

import httpx
import pytest

from routers import admin_mock_exams
from services import mock_exam_service as svc

EXAM_ID = "00000000-0000-4000-8000-000000000968"
R_ID = "00000000-0000-4000-8000-000000000101"
R_ID_2 = "00000000-0000-4000-8000-000000000102"
L_ID = "00000000-0000-4000-8000-000000000201"
L_ID_2 = "00000000-0000-4000-8000-000000000202"
W1_ID = "00000000-0000-4000-8000-000000000301"
W2_ID = "00000000-0000-4000-8000-000000000401"
W2_ID_2 = "00000000-0000-4000-8000-000000000402"


def _base_exam(**overrides) -> dict:
    row = {
        "id": EXAM_ID,
        "code": "MOCK968",
        "title": "Mock 968",
        "status": "published",
        "is_open": True,
        "exam_mode": "sequential",
        "active_section": "not_started",
        "listening_test_id": L_ID,
        "reading_test_id": R_ID,
        "writing_task1_prompt_id": W1_ID,
        "writing_task2_prompt_id": W2_ID,
        "skills": ["listening", "reading", "writing"],
        "reading_minutes": None,
        "writing_minutes": None,
        "total_minutes": 152,
    }
    row.update(overrides)
    return row


class _FakeDb:
    def __init__(self, exam: dict, sittings: list[dict], *, fail_count: bool = False):
        self.exam = dict(exam)
        self.sittings = list(sittings)
        self.fail_count = fail_count
        self.count_queries = 0
        self.after_page = None
        self.updates = 0
        self.rpc_calls: list[str] = []

    def table(self, name: str):
        db = self

        class _Q:
            def __init__(self):
                self._op = "select"
                self._payload = None
                self._ordered = False
                self._range = None

            def select(self, *_a, **_kw):
                self._op = "select"
                return self

            def update(self, payload):
                self._op = "update"
                self._payload = payload
                return self

            def eq(self, *_a, **_kw):
                return self

            def order(self, col, **_kw):
                self._ordered = col == "id"
                return self

            def range(self, start, end):
                self._range = (start, end)
                return self

            def limit(self, *_a):
                return self

            def execute(self):
                if name == "mock_exam_sittings":
                    db.count_queries += 1
                    if db.fail_count:
                        raise RuntimeError("DB timeout")
                    rows = list(db.sittings)
                    if self._range is not None:
                        assert self._ordered, "pages need a stable order"
                        rows = rows[self._range[0]:self._range[1] + 1]
                    page = rows[:1000]  # PostgREST's silent row cap
                    if db.after_page is not None:
                        db.after_page(db)
                    return SimpleNamespace(data=page)
                if name == "mock_exams" and self._op == "update":
                    db.updates += 1
                    db.exam.update(self._payload)
                    return SimpleNamespace(data=[dict(db.exam)])
                return SimpleNamespace(data=[dict(db.exam)])

        return _Q()

    def rpc(self, fn_name: str, _params: dict):
        db = self

        class _R:
            def execute(self):
                db.rpc_calls.append(fn_name)
                return SimpleNamespace(data=dict(db.exam))

        return _R()


def _patch_service(monkeypatch: pytest.MonkeyPatch, db: _FakeDb):
    monkeypatch.setattr(svc, "supabase_admin", db)
    monkeypatch.setattr(svc, "get_published_exam_by_id", lambda _eid: dict(db.exam))
    monkeypatch.setattr(svc, "_require_exam_content_ready", lambda *_a, **_kw: None)
    monkeypatch.setattr(svc, "_reserve_exam_content", lambda *_a, **_kw: None)
    monkeypatch.setattr(svc, "_guard_listening_attachment", lambda *_a, **_kw: None)


def test_exception_hierarchy_does_not_inherit_value_error() -> None:
    assert issubclass(svc.LiveEditCheckUnavailableError, svc.MockExamError)
    assert not issubclass(svc.LiveEditCheckUnavailableError, ValueError)
    assert issubclass(svc.SittingConflictError, svc.MockExamError)
    assert not issubclass(svc.SittingConflictError, ValueError)


def test_level_b_live_in_progress_always_blocks_even_when_done(monkeypatch: pytest.MonkeyPatch) -> None:
    db = _FakeDb(
        _base_exam(active_section="done"),
        [{"status": "lrw_in_progress", "assigned_skills": None}],
    )
    _patch_service(monkeypatch, db)
    with pytest.raises(svc.SittingConflictError, match="Kỳ này còn 1 em đang thi"):
        svc.admin_update_exam(EXAM_ID, {"status": "draft", "title": "Renamed"})
    assert db.updates == 0
    assert db.exam["status"] == "published"
    assert db.exam["title"] == "Mock 968"


@pytest.mark.parametrize("change", [{"status": "archived"}, {"reading_test_id": R_ID_2}])
@pytest.mark.parametrize("void_first", [False, True])
def test_live_sitting_past_the_first_thousand_still_blocks(monkeypatch, change, void_first) -> None:
    waiting = [{"status": "registered", "assigned_skills": None} for _ in range(1000)]
    db = _FakeDb(
        _base_exam(active_section="done"),
        waiting + [{"status": "lrw_in_progress", "assigned_skills": None}],
    )
    if void_first:  # a colleague voids one sitting while the pages are read
        db.after_page = lambda d: d.sittings[0].update(status="void")
    _patch_service(monkeypatch, db)
    with pytest.raises(svc.SittingConflictError):
        svc.admin_update_exam(EXAM_ID, change)
    assert db.count_queries == 2
    assert db.updates == 0


def test_a_thousand_waiting_sittings_do_not_block(monkeypatch) -> None:
    db = _FakeDb(
        _base_exam(active_section="not_started"),
        [{"status": "registered", "assigned_skills": None} for _ in range(1000)],
    )
    _patch_service(monkeypatch, db)
    assert svc.admin_update_exam(EXAM_ID, {"status": "archived"})["status"] == "archived"


def test_registered_blocks_when_in_reading_but_allowed_before_start(monkeypatch: pytest.MonkeyPatch) -> None:
    # In reading section -> registered blocks (409)
    db_live = _FakeDb(
        _base_exam(active_section="reading"),
        [{"status": "registered", "assigned_skills": None}],
    )
    _patch_service(monkeypatch, db_live)
    with pytest.raises(svc.SittingConflictError, match="Kỳ này còn 1 em đang thi"):
        svc.admin_update_exam(EXAM_ID, {"status": "draft"})
    assert db_live.updates == 0

    # Not started -> registered does NOT block (allowed)
    db_pre = _FakeDb(
        _base_exam(active_section="not_started"),
        [{"status": "registered", "assigned_skills": None}],
    )
    _patch_service(monkeypatch, db_pre)
    out = svc.admin_update_exam(EXAM_ID, {"status": "draft"})
    assert out["status"] == "draft"
    assert db_pre.updates == 1


def test_speaking_only_retake_does_not_block_archive(monkeypatch: pytest.MonkeyPatch) -> None:
    db = _FakeDb(
        _base_exam(active_section="reading"),
        [{"status": "lrw_in_progress", "assigned_skills": ["speaking"]}],
    )
    _patch_service(monkeypatch, db)
    out = svc.admin_update_exam(EXAM_ID, {"status": "archived"})
    assert out["status"] == "archived"
    assert db.updates == 1


def test_submitted_unpromoted_writing_blocks_paper_swap_with_new_exam_message(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    db = _FakeDb(
        _base_exam(active_section="done"),
        [
            {"status": "all_submitted", "assigned_skills": None},
            {"status": "all_submitted", "assigned_skills": ["listening", "writing"]},
            {"status": "all_submitted", "assigned_skills": ["listening", "reading"]},
            {"status": "void", "assigned_skills": None},
            {"status": "all_submitted", "assigned_skills": ["speaking"]},
        ],
    )
    _patch_service(monkeypatch, db)
    with pytest.raises(
        svc.SittingConflictError,
        match="Kỳ này đã có 3 em làm bài nên không đổi đề được. Hãy tạo kỳ mới.",
    ):
        svc.admin_update_exam(EXAM_ID, {"writing_task2_prompt_id": W2_ID_2})
    assert db.updates == 0
    assert db.exam["writing_task2_prompt_id"] == W2_ID


def test_value_comparison_no_extra_count_query_and_minutes_default_60(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    db = _FakeDb(
        _base_exam(active_section="reading"),
        [{"status": "lrw_in_progress", "assigned_skills": None}],
    )
    _patch_service(monkeypatch, db)

    # Rename, reorder skills, same IDs, reading_minutes None->60, increase total_minutes: ZERO count queries!
    svc.admin_update_exam(EXAM_ID, {"title": "New Name"})
    svc.admin_update_exam(EXAM_ID, {"skills": ["writing", "reading", "listening"]})
    svc.admin_update_exam(EXAM_ID, {"listening_test_id": L_ID, "reading_minutes": 60, "total_minutes": 180})
    assert db.count_queries == 0

    # reading_minutes None (treated as 60) -> 45 is a decrease -> 409!
    with pytest.raises(svc.SittingConflictError, match="Kỳ này còn 1 em đang thi"):
        svc.admin_update_exam(EXAM_ID, {"reading_minutes": 45})
    assert db.count_queries == 1


def test_mixed_patch_exam_mode_and_status_blocks_before_rpc(monkeypatch: pytest.MonkeyPatch) -> None:
    db = _FakeDb(
        _base_exam(active_section="listening"),
        [{"status": "lrw_in_progress", "assigned_skills": None}],
    )
    _patch_service(monkeypatch, db)
    with pytest.raises(svc.SittingConflictError):
        svc.admin_update_exam(EXAM_ID, {"exam_mode": "retake", "status": "draft"})
    assert db.rpc_calls == []
    assert db.updates == 0


def test_count_failure_raises_503_and_leaves_exam_unchanged(monkeypatch: pytest.MonkeyPatch) -> None:
    db = _FakeDb(_base_exam(active_section="reading"), [], fail_count=True)
    _patch_service(monkeypatch, db)
    with pytest.raises(svc.LiveEditCheckUnavailableError, match="Chưa kiểm được kỳ có người đang thi không. Thử lại."):
        svc.admin_update_exam(EXAM_ID, {"status": "draft"})
    assert db.updates == 0


def test_update_exam_route_maps_409_and_503(monkeypatch: pytest.MonkeyPatch) -> None:
    from fastapi import FastAPI

    import main

    app = FastAPI(exception_handlers=main.app.exception_handlers)
    app.include_router(admin_mock_exams.router)

    async def _fake_admin(_auth=None):
        return {"id": "admin-968", "role": "admin"}

    async def _fake_write(_exam_id, fn, *args, **_kw):
        return fn(*args)

    monkeypatch.setattr(admin_mock_exams, "require_admin", _fake_admin)
    monkeypatch.setattr(admin_mock_exams, "_assignment_write", _fake_write)
    monkeypatch.setattr(admin_mock_exams, "_require_445_flag", lambda _patch: None)

    async def _run():
        transport = httpx.ASGITransport(app=app, raise_app_exceptions=False)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            with patch.object(
                svc,
                "admin_update_exam",
                side_effect=svc.SittingConflictError("Kỳ này còn 2 em đang thi. Thu bài hoặc huỷ lượt của các em trước, rồi mới đổi được."),
            ):
                r409 = await client.patch(f"/admin/mock-exams/{EXAM_ID}", json={"status": "draft"})
            with patch.object(
                svc,
                "admin_update_exam",
                side_effect=svc.LiveEditCheckUnavailableError("Chưa kiểm được kỳ có người đang thi không. Thử lại."),
            ):
                r503 = await client.patch(f"/admin/mock-exams/{EXAM_ID}", json={"status": "draft"})
            return r409, r503

    r409, r503 = asyncio.run(_run())
    assert r409.status_code == 409
    assert "Kỳ này còn 2 em đang thi" in r409.text
    assert r503.status_code == 503
    assert r503.json()["detail"]["error_code"] == "live_edit_check_unavailable"
    assert r503.json()["detail"]["message"] == "Chưa kiểm được kỳ có người đang thi không. Thử lại."
