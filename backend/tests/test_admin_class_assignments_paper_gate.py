"""routers/admin_class_assignments — which papers a class may be given (GĐ 5).

`status = published` is NOT the same as "a student can open this". Papers marked
`exam_only` (mig 170) are reserved for mock sittings: the student Reading and
Listening endpoints answer 404 to anyone without one. Most of the Cambridge
library is flagged that way.

Giving one as class homework produces the worst kind of failure — the ledger
records the whole class as owing work, the teacher sees "chưa nộp" mounting, and
every student who clicks it gets "không tìm thấy đề". Nothing in that loop tells
anyone the assignment itself was impossible.

Checked in the backend because the picker is convenience, not the gate: an admin
can hold the modal open across a publish/reserve change, and the request can be
replayed.
"""

from __future__ import annotations

from unittest.mock import AsyncMock, patch

import pytest
from fastapi import HTTPException

from routers import admin_class_assignments as mod
from services import mock_correction_service


class _Resp:
    def __init__(self, data): self.data = data


class _Table:
    def __init__(self, rows): self._rows = list(rows)

    def select(self, *_a, **_k): return self
    def eq(self, f, v):
        self._rows = [r for r in self._rows if str(r.get(f)) == str(v)]
        return self
    def limit(self, *_a): return self

    def update(self, patch):
        self._patch = dict(patch)
        return self

    def execute(self):
        if getattr(self, "_patch", None) is not None:
            for r in self._rows:
                r.update(self._patch)
        return _Resp(self._rows)


def _db(paper, *, skill="reading", mapped=True):
    rows = [paper] if paper else []
    db = type("DB", (), {})()
    def table(name):
        if name in ("reading_tests", "listening_tests"):
            return _Table(rows)
        if name == "exam_content_cohorts":
            return _Table([{
                "content_kind": skill,
                "content_id": "uuid-1", "cohort_id": "c1",
            }] if mapped else [])
        return _Table([{"id": "c1"}])
    db.table = table
    return db


def _body(skill="reading", **over):
    payload = dict(
        skill=skill, title="Bài tập đọc", content_id="uuid-1", due_date="2026-08-10",
    )
    payload.update(over)
    return mod.AssignmentCreate(**payload)


def _playable(**over):
    """A listening paper the student endpoint would actually serve."""
    row = {"id": "uuid-1", "title": "Đề nghe 1", "status": "published",
           "exam_only": False, "assembled_audio_storage_path": "a/b.mp3",
           "full_audio_storage_path": None}
    row.update(over)
    return row


async def _create(
    paper, skill="reading", *, mapped=True, explanation_ready=True, capture=None, **body_overrides,
):
    def atomic_assignment(*_args, **kwargs):
        if capture is not None:
            capture.update(kwargs)
        policy = (kwargs.get("content_config") or {}).get("correction_policy") or {}
        if policy.get("web_explanation_mode") != "disabled" and not explanation_ready:
            raise mod.ExplanationApprovalError(
                "Chỉ bật web explanation khi đề có đủ đúng 40 objects từ Q1 đến Q40."
            )
        return {"assignment": {"id": "a1"}, "student_count": 3,
                "unactivated_count": 0,
                "exam_scope_kind": kwargs.get("exam_scope_kind")}

    with patch.object(mod, "require_admin", AsyncMock(return_value={"id": "adm"})), \
         patch.object(mod, "_require_cohort", lambda _c: None), \
         patch.object(mod, "supabase_admin", _db(paper, skill=skill, mapped=mapped)), \
         patch("services.mock_correction_service.assert_scored_paper_ready", lambda *_a, **_k: None), \
         patch.object(mod, "create_class_assignment", atomic_assignment):
        return await mod.create_assignment("c1", _body(skill, **body_overrides), None)


@pytest.mark.asyncio
async def test_an_ordinary_published_paper_can_be_given():
    out = await _create({"id": "uuid-1", "title": "Đề luyện 1",
                         "status": "published", "exam_only": False})
    assert out["student_count"] == 3


@pytest.mark.asyncio
async def test_an_explicitly_hidden_paper_needs_controlled_practice():
    with pytest.raises(Exception) as exc:
        await _create({
            "id": "uuid-1", "title": "Đề riêng", "status": "published",
            "exam_only": False, "is_public": False,
        })
    assert getattr(exc.value, "status_code", None) == 400

    out = await _create({
        "id": "uuid-1", "title": "Đề riêng", "status": "published",
        "exam_only": False, "is_public": False,
    }, delivery_mode="assigned_practice")
    assert out["student_count"] == 3


@pytest.mark.asyncio
@pytest.mark.parametrize("skill", ["reading", "listening"])
async def test_a_paper_reserved_for_mock_sittings_needs_controlled_practice(skill):
    with pytest.raises(Exception) as exc:
        await _create({"id": "uuid-1", "title": "Cam 18 Test 1",
                       "status": "published", "exam_only": True}, skill)
    assert getattr(exc.value, "status_code", None) == 400
    assert "kho kỳ thi" in str(getattr(exc.value, "detail", ""))


@pytest.mark.asyncio
@pytest.mark.parametrize("skill", ["reading", "listening"])
async def test_a_reserved_paper_can_be_given_with_item_scoped_entitlement(skill):
    paper = {"id": "uuid-1", "title": "Cam 18 Test 1", "status": "published",
             "exam_only": True}
    if skill == "listening":
        paper["assembled_audio_storage_path"] = "cam18/test1.mp3"
        paper["full_audio_storage_path"] = None
    out = await _create(
        paper, skill,
        delivery_mode="assigned_practice",
        web_explanation_mode="immediate_after_capture",
    )
    assert out["student_count"] == 3


@pytest.mark.asyncio
@pytest.mark.parametrize("skill", ["reading", "listening"])
@pytest.mark.parametrize("delivery_mode", ["standard", "assigned_practice"])
@pytest.mark.parametrize("explanation_mode", ["immediate_after_capture", "admin_release"])
async def test_enabling_explanations_approves_and_requires_40_of_40_for_every_delivery_mode(
    skill, delivery_mode, explanation_mode,
):
    paper = _playable() if skill == "listening" else {
        "id": "uuid-1", "title": "Đề đọc", "status": "published", "exam_only": False,
    }
    with pytest.raises(Exception) as exc:
        await _create(
            paper,
            skill,
            explanation_ready=False,
            delivery_mode=delivery_mode,
            web_explanation_mode=explanation_mode,
        )
    assert getattr(exc.value, "status_code", None) == 400
    assert "40 objects" in str(getattr(exc.value, "detail", ""))

    out = await _create(
        paper,
        skill,
        explanation_ready=True,
        delivery_mode=delivery_mode,
        web_explanation_mode=explanation_mode,
    )
    assert out["student_count"] == 3


@pytest.mark.asyncio
@pytest.mark.parametrize("skill", ["reading", "listening"])
async def test_an_unmapped_reserved_paper_gets_scope_in_the_assignment_transaction(skill):
    paper = {"id": "uuid-1", "title": "Cam 18 Test 1", "status": "published",
             "exam_only": True}
    if skill == "listening":
        paper["assembled_audio_storage_path"] = "cam18/test1.mp3"
        paper["full_audio_storage_path"] = None
    out = await _create(
        paper, skill, mapped=False, delivery_mode="assigned_practice",
    )
    assert out["student_count"] == 3
    assert out["exam_scope_kind"] == skill


@pytest.mark.asyncio
async def test_an_unpublished_paper_is_still_refused():
    with pytest.raises(Exception) as exc:
        await _create({"id": "uuid-1", "title": "Nháp", "status": "draft",
                       "exam_only": False})
    assert getattr(exc.value, "status_code", None) == 400


@pytest.mark.asyncio
async def test_a_paper_that_does_not_exist_is_a_404_not_a_silent_give():
    with pytest.raises(Exception) as exc:
        await _create(None)
    assert getattr(exc.value, "status_code", None) == 404


def test_a_reading_or_listening_task_must_name_a_paper():
    """Without content_id there is nothing to open and nothing to match a
    hand-in against — the item would sit unsubmittable forever."""
    with pytest.raises(Exception):
        mod.AssignmentCreate(skill="reading", title="x", due_date="2026-08-10")


@pytest.mark.asyncio
@pytest.mark.parametrize("skill", ["reading", "listening"])
@pytest.mark.parametrize("choice", [{}, {"delivery_mode": "standard"}])
async def test_a_public_paper_given_the_default_way_admits_the_class_attempt(skill, choice):
    """CLASS-GIVE-STANDARD-UNSTARTABLE-1: the database admits a class-linked
    attempt only when the give says `assigned_practice`."""
    captured = {}
    await _create(_playable(is_public=True), skill, capture=captured, **choice)
    assert captured["content_config"]["delivery_mode"] == "assigned_practice"


@pytest.mark.asyncio
@pytest.mark.parametrize("skill", ["reading", "listening"])
async def test_the_default_way_still_refuses_a_locked_paper(skill):
    captured = {}
    with pytest.raises(HTTPException) as exc:
        await _create(_playable(is_public=False), skill, capture=captured,
                      delivery_mode="standard")
    assert exc.value.status_code == 400
    assert captured == {}


# ── đề nghe: xuất bản chưa chắc bật lên nghe được ───────────────────────


@pytest.mark.asyncio
async def test_a_listening_paper_with_no_audio_is_refused():
    """Clearing the assembled audio (section audio replaced) leaves the row
    published while the student endpoint answers 422 — the same
    owed-but-unopenable trap as exam_only."""
    with pytest.raises(Exception) as exc:
        await _create(_playable(assembled_audio_storage_path=None,
                                full_audio_storage_path=None), "listening",
                      web_explanation_mode="immediate_after_capture")
    assert getattr(exc.value, "status_code", None) == 400
    assert "audio" in str(getattr(exc.value, "detail", "")).lower()


@pytest.mark.asyncio
@pytest.mark.parametrize("col", ["assembled_audio_storage_path",
                                 "full_audio_storage_path"])
async def test_either_audio_path_is_enough(col):
    """The student endpoint accepts either — refusing a paper it would serve is
    as wrong as accepting one it would not."""
    row = _playable(assembled_audio_storage_path=None, full_audio_storage_path=None)
    row[col] = "x/y.mp3"
    out = await _create(row, "listening")
    assert out["student_count"] == 3


@pytest.mark.asyncio
@pytest.mark.parametrize("delivery_mode", ["standard", "assigned_practice"])
async def test_programme_form_cannot_be_given_as_impossible_class_homework(delivery_mode):
    with pytest.raises(HTTPException) as exc:
        await _create(
            _playable(content_package_id="package-1", scoring_policy="report_only"),
            "listening", delivery_mode=delivery_mode,
        )
    assert exc.value.status_code == 400
    assert "chưa hỗ trợ giao qua lớp" in exc.value.detail


@pytest.mark.asyncio
async def test_non_programme_report_only_paper_keeps_existing_class_path():
    out = await _create(
        _playable(content_package_id=None, scoring_policy="report_only"), "listening",
    )
    assert out["student_count"] == 3


@pytest.mark.asyncio
async def test_a_reading_paper_is_not_asked_for_audio():
    """Reading has no audio columns at all; requiring them would refuse every
    reading paper."""
    out = await _create({"id": "uuid-1", "title": "Đề đọc", "status": "published",
                         "exam_only": False}, "reading")
    assert out["student_count"] == 3


# ── xoá bài giao: hàm SQL tự đọc bằng chứng, router không vá trước ───────


class _RpcDB:
    """Records the order of operations."""

    def __init__(self, assignment):
        self.calls: list[str] = []
        self._assignment = assignment

    def table(self, name):
        self.calls.append(f"table:{name}")
        return _Table([self._assignment] if name == "class_assignments" else [])

    def table(self, name):
        self.calls.append(f"table:{name}")
        rows = [{"id": "asg-1"}] if name == "class_assignments" else []
        q = type("_Q", (), {
            "select": lambda s, *_a: s,
            "eq": lambda s, *_a: s,
            "order": lambda s, *_a: s,
            "range": lambda s, *_a: s,
            "limit": lambda s, *_a: s,
            "execute": lambda s: _Resp(rows),
        })()
        return q

    def rpc(self, fn, _params):
        self.calls.append(f"rpc:{fn}")
        return type("R", (), {"execute": lambda _s: _Resp(True)})()


@pytest.mark.asyncio
async def test_delete_asks_the_locking_rpc_and_nothing_else():
    """The mid-attempt pre-check (Mục 946) verifies no active Reading, Listening,
    or Speaking work exists before delegating to the locking RPC (mig 181)."""
    from routers import admin_class_assignments as m

    db = _RpcDB({"id": "asg-1", "cohort_id": "c1", "skill": "reading",
                 "content_id": "t1", "status": "published"})
    with patch.object(m, "require_admin", AsyncMock(return_value={"id": "adm"})), \
         patch.object(m, "supabase_admin", db):
        await m.delete_assignment("c1", "asg-1", None)

    assert db.calls == [
        "table:class_assignments",
        "table:class_assignment_items",
        "rpc:fn_delete_class_assignment_if_unsubmitted",
    ]


@pytest.mark.asyncio
async def test_delete_partial_advanced_vocab_evidence_returns_conflict():
    """The migration-281 evidence trigger is a user-visible conflict, not an
    unexpected server failure, and the protected rows remain untouched."""
    from routers import admin_class_assignments as m

    class _GuardedRpcDB:
        def __init__(self): self.calls = []
        def table(self, name):
            self.calls.append(f"table:{name}")
            rows = [{"id": "asg-1"}] if name == "class_assignments" else []
            return type("_Q", (), {
                "select": lambda s, *_a: s,
                "eq": lambda s, *_a: s,
                "order": lambda s, *_a: s,
                "range": lambda s, *_a: s,
                "limit": lambda s, *_a: s,
                "execute": lambda s: _Resp(rows),
            })()
        def rpc(self, fn, _params):
            self.calls.append(f"rpc:{fn}")
            return self
        def execute(self):
            raise RuntimeError(
                "23503: cannot delete assignment item with advanced vocabulary evidence"
            )

    db = _GuardedRpcDB()
    with patch.object(m, "require_admin", AsyncMock(return_value={"id": "adm"})), \
         patch.object(m, "supabase_admin", db), \
         pytest.raises(HTTPException) as exc:
        await m.delete_assignment("c1", "asg-1", None)

    assert exc.value.status_code == 409
    assert "không xoá được" in exc.value.detail
    assert db.calls == [
        "table:class_assignments",
        "table:class_assignment_items",
        "rpc:fn_delete_class_assignment_if_unsubmitted",
    ]


class _CaptureTable:
    def __init__(self, store, name="class_assignments"):
        self._store = store
        self._name = name
        self._op = "update"

    def select(self, *_a): self._op = "select"; return self
    def update(self, patch): self._op = "update"; self._store.append(dict(patch)); return self
    def eq(self, *_a): return self
    def limit(self, *_a): return self
    def order(self, *_a, **_kw): return self
    def range(self, *_a): return self
    def execute(self):
        if self._op == "select":
            if self._name == "class_assignment_items":
                return _Resp([])
            return _Resp([{"id": "asg-1", "cohort_id": "c1", "status": "published", "skill": "course", "due_at": None}])
        return _Resp([{"id": "asg-1"}])


async def _patch_status(new_status):
    from routers import admin_class_assignments as m

    seen: list[dict] = []
    db = type("DB", (), {})()
    db.table = lambda n: _CaptureTable(seen, n)
    with patch.object(m, "require_admin", AsyncMock(return_value={"id": "adm"})), \
         patch.object(m, "supabase_admin", db):
        await m.update_assignment("c1", "asg-1",
                                  m.AssignmentPatch(status=new_status), None)
    return seen[0]


@pytest.mark.asyncio
@pytest.mark.parametrize("new_status", ["archived", "published"])
async def test_changing_status_writes_only_the_status(new_status):
    """Archiving and reopening no longer move any cutoff, because there is no
    cutoff: whether an attempt counts is answered by its link, not by when it
    was submitted relative to the give."""
    written = await _patch_status(new_status)
    assert written == {"status": new_status}



@pytest.mark.asyncio
async def test_public_drill_keeps_paper_public_but_uses_class_admission(monkeypatch):
    paper = _playable(is_public=True, test_type="drill")
    captured = {}
    monkeypatch.setattr(mod, "_prepare_listening_drill",
                        lambda *_args: {"dictation_required": True, "sections": [1]})
    await _create(paper, skill="listening", capture=captured,
                  listening_skill_drill=True, dictation_required=True)
    assert captured["content_config"]["delivery_mode"] == "assigned_practice"
    assert captured["content_config"]["skill_drill"]["dictation_required"] is True
    assert paper["is_public"] is True
