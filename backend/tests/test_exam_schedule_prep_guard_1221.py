"""Tests for Mục 1221 (D-1587) — lên lịch kỳ thi: báo rõ khi bước chuẩn bị đề chưa xong."""
from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest
from fastapi.testclient import TestClient

from services import mock_exam_audience_service as audience_svc
from services import mock_exam_service as svc

EXAM_ID = "11111111-1111-4111-8111-111111111111"
PROMPT_1 = "22222222-2222-4222-8222-222222222222"
PROMPT_2 = "33333333-3333-4333-8333-333333333333"
ACTOR_ID = "44444444-4444-4444-8444-444444444444"


def _exam_row(**overrides) -> dict:
    base = {
        "id": EXAM_ID,
        "code": "EXAM-1221",
        "title": "Exam 1221",
        "status": "draft",
        "exam_mode": "sequential",
        "writing_task1_prompt_id": PROMPT_1,
        "writing_task2_prompt_id": PROMPT_2,
    }
    base.update(overrides)
    return base


class _PrepTable:
    """Fake Supabase table supporting chained select/update + in_/eq + execute."""

    def __init__(self, db: "_FakeDB", name: str) -> None:
        self._db = db
        self._name = name
        self._op = ""
        self._payload: dict | None = None
        self._ids: list[str] = []

    def select(self, _cols: str):
        self._op = "select"
        return self

    def update(self, payload: dict):
        self._op = "update"
        self._payload = dict(payload)
        return self

    def in_(self, _col: str, ids: list[str]):
        self._ids = [str(x) for x in ids]
        return self

    def eq(self, _col: str, val: str):
        self._ids = [str(val)]
        return self

    def execute(self):
        return self._db.execute(self._name, self._op, self._payload, self._ids)


class _FakeDB:
    def __init__(
        self,
        *,
        prompts: dict[str, bool] | None = None,
        update_effects: list | None = None,
        select_effects: list | None = None,
    ) -> None:
        self.prompts = dict(prompts or {PROMPT_1: False, PROMPT_2: False})
        self.update_effects = list(update_effects or [])
        self.select_effects = list(select_effects or [])
        self.prompt_updates: list[list[str]] = []
        self.prompt_selects: list[list[str]] = []
        self.exam_updates: list[dict] = []
        self.rpc_calls: list[tuple[str, dict]] = []

    def table(self, name: str) -> _PrepTable:
        return _PrepTable(self, name)

    def rpc(self, name: str, params: dict):
        self.rpc_calls.append((name, dict(params)))

        class _Call:
            def execute(_self):
                return SimpleNamespace(data={"id": EXAM_ID, "status": "draft"})

        return _Call()

    def execute(self, name: str, op: str, payload: dict | None, ids: list[str]):
        if name == "mock_exams" and op == "update":
            self.exam_updates.append(dict(payload or {}))
            return SimpleNamespace(data=[_exam_row(**(payload or {}))])
        if name == "writing_prompts":
            if op == "select":
                self.prompt_selects.append(list(ids))
                if self.select_effects:
                    eff = self.select_effects.pop(0)
                    if isinstance(eff, Exception):
                        raise eff
                    return SimpleNamespace(data=eff)
                return SimpleNamespace(
                    data=[{"id": pid, "exam_only": self.prompts.get(pid, False)} for pid in ids if pid in self.prompts]
                )
            if op == "update":
                self.prompt_updates.append(list(ids))
                if self.update_effects:
                    eff = self.update_effects.pop(0)
                    if eff == "lost_reply":
                        for pid in ids:
                            self.prompts[pid] = True
                        raise RuntimeError("arbitrary connection reset")
                    if isinstance(eff, Exception):
                        raise eff
                    return SimpleNamespace(data=eff)
                for pid in ids:
                    self.prompts[pid] = True
                return SimpleNamespace(data=[{"id": pid, "exam_only": True} for pid in ids])
        return SimpleNamespace(data=[])


def _patch_service(monkeypatch: pytest.MonkeyPatch, db: _FakeDB, current_exam: dict | None = None) -> None:
    monkeypatch.setattr(svc, "supabase_admin", db)
    monkeypatch.setattr(svc, "get_published_exam_by_id", lambda _id: dict(current_exam or _exam_row()))
    monkeypatch.setattr(svc, "_require_exam_content_ready", lambda *_a, **_kw: None)
    monkeypatch.setattr(svc, "_guard_listening_attachment", lambda *_a, **_kw: None)


def test_error_class_is_not_value_error() -> None:
    err = svc.ExamContentNotSealedError(prior_status="draft")
    assert not isinstance(err, ValueError)
    assert "bản nháp" in str(err)
    err_existing = svc.ExamContentNotSealedError(prior_status="published")
    assert "giữ nguyên như trước" in str(err_existing)
    err_archived = svc.ExamContentNotSealedError(prior_status="archived")
    assert "bản nháp" not in str(err_archived)
    assert "giữ nguyên như trước" in str(err_archived)


def test_fails_twice_raises_503_draft_unchanged_no_mode_change(monkeypatch: pytest.MonkeyPatch) -> None:
    db = _FakeDB(update_effects=[RuntimeError("boom-1"), RuntimeError("boom-2")])
    _patch_service(monkeypatch, db)

    with pytest.raises(svc.ExamContentNotSealedError) as exc:
        svc.admin_update_exam(EXAM_ID, {"status": "published", "exam_mode": "self_paced"}, ACTOR_ID)

    assert "bản nháp" in str(exc.value)
    assert len(db.prompt_updates) == 2
    assert db.rpc_calls == []
    assert db.exam_updates == []


def test_fails_once_retries_once_and_publishes(monkeypatch: pytest.MonkeyPatch) -> None:
    db = _FakeDB(update_effects=[RuntimeError("transient")])
    _patch_service(monkeypatch, db)

    out = svc.admin_update_exam(EXAM_ID, {"status": "published"}, ACTOR_ID)

    assert out["status"] == "published"
    assert len(db.prompt_updates) == 2
    assert db.prompts[PROMPT_1] is True
    assert db.prompts[PROMPT_2] is True
    assert db.exam_updates == [{"status": "published"}]


def test_lost_reply_reads_back_without_second_write(monkeypatch: pytest.MonkeyPatch) -> None:
    db = _FakeDB(update_effects=["lost_reply"])
    _patch_service(monkeypatch, db)

    out = svc.admin_update_exam(EXAM_ID, {"status": "published"}, ACTOR_ID)

    assert out["status"] == "published"
    assert len(db.prompt_updates) == 1
    assert db.prompts[PROMPT_1] is True
    assert db.prompts[PROMPT_2] is True


def test_partial_one_of_two_rows_is_not_done(monkeypatch: pytest.MonkeyPatch) -> None:
    partial = [{"id": PROMPT_1, "exam_only": True}]
    db = _FakeDB(update_effects=[partial, partial])
    _patch_service(monkeypatch, db)

    with pytest.raises(svc.ExamContentNotSealedError):
        svc.admin_update_exam(EXAM_ID, {"status": "published"}, ACTOR_ID)

    assert db.exam_updates == []
    assert len(db.prompt_updates) == 2


def test_both_readbacks_fail_returns_503_no_publish(monkeypatch: pytest.MonkeyPatch) -> None:
    db = _FakeDB(
        update_effects=[RuntimeError("u1"), RuntimeError("u2")],
        select_effects=[RuntimeError("pre"), RuntimeError("r1"), RuntimeError("r2")],
    )
    _patch_service(monkeypatch, db)

    with pytest.raises(svc.ExamContentNotSealedError):
        svc.admin_update_exam(EXAM_ID, {"status": "published"}, ACTOR_ID)

    assert db.exam_updates == []


def test_duplicate_empty_and_missing_prompt_ids(monkeypatch: pytest.MonkeyPatch) -> None:
    # Same ID in both columns -> batched once with single unique ID.
    db_dup = _FakeDB(prompts={PROMPT_1: True})
    _patch_service(monkeypatch, db_dup, _exam_row(writing_task1_prompt_id=PROMPT_1, writing_task2_prompt_id=PROMPT_1))
    svc.admin_update_exam(EXAM_ID, {"status": "published"}, ACTOR_ID)
    assert db_dup.prompt_updates == [[PROMPT_1]]

    # One column empty -> only the present ID.
    db_one = _FakeDB(prompts={PROMPT_2: True})
    _patch_service(monkeypatch, db_one, _exam_row(writing_task1_prompt_id=None, writing_task2_prompt_id=PROMPT_2))
    svc.admin_update_exam(EXAM_ID, {"status": "published"}, ACTOR_ID)
    assert db_one.prompt_updates == [[PROMPT_2]]

    # Both empty -> zero calls.
    db_none = _FakeDB(prompts={})
    _patch_service(monkeypatch, db_none, _exam_row(writing_task1_prompt_id=None, writing_task2_prompt_id=None))
    svc.admin_update_exam(EXAM_ID, {"status": "published"}, ACTOR_ID)
    assert db_none.prompt_updates == []


def test_rename_published_exam_makes_zero_prep_calls(monkeypatch: pytest.MonkeyPatch) -> None:
    db = _FakeDB()
    _patch_service(monkeypatch, db, _exam_row(status="published"))

    out = svc.admin_update_exam(EXAM_ID, {"title": "Renamed"}, ACTOR_ID)

    assert out["title"] == "Renamed"
    assert db.prompt_updates == []
    assert db.prompt_selects == []


def test_swap_writing_prompt_on_published_exam_fails_with_existing_message(monkeypatch: pytest.MonkeyPatch) -> None:
    db = _FakeDB(update_effects=[RuntimeError("fail-1"), RuntimeError("fail-2")])
    _patch_service(monkeypatch, db, _exam_row(status="published"))

    with pytest.raises(svc.ExamContentNotSealedError) as exc:
        svc.admin_update_exam(EXAM_ID, {"writing_task1_prompt_id": PROMPT_1}, ACTOR_ID)

    assert "giữ nguyên như trước" in str(exc.value)
    assert db.exam_updates == []


def test_republish_archived_exam_uses_non_draft_message(monkeypatch: pytest.MonkeyPatch) -> None:
    db = _FakeDB(update_effects=[RuntimeError("fail-1"), RuntimeError("fail-2")])
    _patch_service(monkeypatch, db, _exam_row(status="archived"))

    with pytest.raises(svc.ExamContentNotSealedError) as exc:
        svc.admin_update_exam(EXAM_ID, {"status": "published"}, ACTOR_ID)

    assert "bản nháp" not in str(exc.value)
    assert "giữ nguyên như trước" in str(exc.value)
    assert db.exam_updates == []


def test_self_paced_schedule_prepares_before_mirror_assignments(monkeypatch: pytest.MonkeyPatch) -> None:
    order: list[str] = []
    exam = _exam_row(exam_mode="self_paced")
    monkeypatch.setattr(audience_svc, "_require_enabled", lambda: None)
    monkeypatch.setattr(audience_svc, "_load_exam", lambda _id: exam)
    monkeypatch.setattr(audience_svc, "_rows", lambda _id: [{"selected": True, "user_id": "u1", "student_id": "s1"}])
    monkeypatch.setattr(audience_svc, "schedule_missing", lambda _e, _r: [])
    monkeypatch.setattr(audience_svc, "_precheck_mirror", lambda _e, _r: order.append("precheck"))

    def _fail_prep(*_a, **_kw):
        order.append("prep")
        raise svc.ExamContentNotSealedError(prior_status="draft")

    def _mirror(*_a, **_kw):
        order.append("mirror")
        return {"created": 1}

    monkeypatch.setattr(svc, "require_writing_content_prepared", _fail_prep)
    monkeypatch.setattr(audience_svc, "_mirror_assignments", _mirror)
    admin_update_spy = MagicMock()
    monkeypatch.setattr(svc, "admin_update_exam", admin_update_spy)

    with pytest.raises(svc.ExamContentNotSealedError):
        audience_svc.schedule(EXAM_ID, ACTOR_ID)

    assert order == ["precheck", "prep"]
    assert admin_update_spy.call_count == 0


def test_routes_return_503_on_prep_error(monkeypatch: pytest.MonkeyPatch) -> None:
    import main
    from routers import admin_mock_exams as route_mod

    async def _fake_admin(_auth=None):
        return {"id": ACTOR_ID, "role": "admin"}

    async def _fake_write(_exam_id, fn, *args, **kwargs):
        return fn(*args, **kwargs)

    monkeypatch.setattr(route_mod, "require_admin", _fake_admin)
    monkeypatch.setattr(route_mod, "_assignment_write", _fake_write)
    monkeypatch.setattr(route_mod, "_require_445_flag", lambda _patch: None)

    def _raise_draft(*_a, **_kw):
        raise svc.ExamContentNotSealedError(prior_status="draft")

    monkeypatch.setattr(audience_svc, "schedule", _raise_draft)
    monkeypatch.setattr(svc, "admin_update_exam", _raise_draft)

    client = TestClient(main.app)
    r_sched = client.post(f"/admin/mock-exams/{EXAM_ID}/schedule", headers={"Authorization": "Bearer test"})
    assert r_sched.status_code == 503
    assert "bản nháp" in r_sched.json()["detail"]["message"]

    r_patch = client.patch(
        f"/admin/mock-exams/{EXAM_ID}",
        headers={"Authorization": "Bearer test"},
        json={"status": "published"},
    )
    assert r_patch.status_code == 503
    assert "bản nháp" in r_patch.json()["detail"]["message"]


def test_logs_warning_when_prompt_unprepared_before_publish(monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture) -> None:
    db = _FakeDB(prompts={PROMPT_1: False, PROMPT_2: True})
    _patch_service(monkeypatch, db)

    with caplog.at_level("WARNING"):
        svc.admin_update_exam(EXAM_ID, {"status": "published"}, ACTOR_ID)

    assert any(EXAM_ID in rec.message and PROMPT_1 in rec.message for rec in caplog.records)


def test_schedule_route_503_then_retry_200(monkeypatch: pytest.MonkeyPatch) -> None:
    import main
    from routers import admin_mock_exams as route_mod

    async def _fake_admin(_auth=None):
        return {"id": ACTOR_ID, "role": "admin"}

    async def _fake_write(_exam_id, fn, *args, **kwargs):
        return fn(*args, **kwargs)

    db = _FakeDB(update_effects=[RuntimeError("boom-1"), RuntimeError("boom-2")])
    _patch_service(monkeypatch, db)
    monkeypatch.setattr(route_mod, "require_admin", _fake_admin)
    monkeypatch.setattr(route_mod, "_assignment_write", _fake_write)
    monkeypatch.setattr(audience_svc, "_require_enabled", lambda: None)
    monkeypatch.setattr(audience_svc, "_load_exam", lambda _id: _exam_row(exam_mode="self_paced"))
    monkeypatch.setattr(audience_svc, "_rows", lambda _id: [{"selected": True, "user_id": "u1", "student_id": "s1"}])
    monkeypatch.setattr(audience_svc, "schedule_missing", lambda _e, _r: [])
    monkeypatch.setattr(audience_svc, "_precheck_mirror", lambda _e, _r: None)
    monkeypatch.setattr(audience_svc, "_mirror_assignments", lambda *_a, **_kw: {"created": 1})

    client = TestClient(main.app)
    r_first = client.post(f"/admin/mock-exams/{EXAM_ID}/schedule", headers={"Authorization": "Bearer test"})
    assert r_first.status_code == 503
    assert "bản nháp" in r_first.json()["detail"]["message"]
    assert db.exam_updates == []

    r_retry = client.post(f"/admin/mock-exams/{EXAM_ID}/schedule", headers={"Authorization": "Bearer test"})
    assert r_retry.status_code == 200
    assert r_retry.json()["status"] == "published"
    assert r_retry.json()["selected"] == 1
    assert len(db.exam_updates) == 1
    assert db.exam_updates[0]["status"] == "published"
