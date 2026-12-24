"""Mục 827 PR 2 (CLASS-GIVE-OFFLOOP-1): create_assignment & backfill_assignment off event loop
cùng đủ các rào chắn điều 1, 2, 4, 5, 6, 7 (3 ca không give_request_id), 8 (đổi bản giữa 2 lần đọc)."""

from __future__ import annotations

import asyncio
import threading
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest
from fastapi import HTTPException

from offloop_harness import FakeDB, run_route
from routers import admin_class_assignments as mod
from services.class_assignment_service import CourseBankChangedError, EmptyRosterError

CID = "c1"
CRS = "crs1"
BID = "b1"
TID = "t1"
SET_ID = "set1"
AID = "a1"
ADMIN = {"id": "admin-1", "email": "a@example.test", "user_metadata": {}}


class _StatefulQuery:
    def __init__(self, db, name):
        self.db, self.name = db, name
        self.filters = []
        self.limit_n = None
        self.op = "select"
        self.payload = None

    def select(self, *_a, **_k):
        return self

    def order(self, *_a, **_k):
        return self

    def range(self, _a, _b):
        return self

    def eq(self, col, val):
        if col in ("id", "cohort_id") and isinstance(val, str):
            low = val.lower()
            self.filters.append(lambda r: str(r.get(col) or "").lower() == low)
        else:
            self.filters.append(lambda r: r.get(col) == val)
        return self

    def in_(self, col, vals):
        allowed = set(vals)
        self.filters.append(lambda r: r.get(col) in allowed)
        return self

    def limit(self, n):
        self.limit_n = n
        return self

    def execute(self):
        self.db.calls.append((self.op, self.name, threading.get_ident()))
        rows = [dict(r) for r in self.db.tables.get(self.name, []) if all(f(r) for f in self.filters)]
        if self.limit_n is not None:
            rows = rows[:self.limit_n]
        return SimpleNamespace(data=rows, count=len(rows))


class _StatefulDB:
    def __init__(self, tables=None, rpc_fn=None):
        self.tables = {k: [dict(r) for r in v] for k, v in (tables or {}).items()}
        self.calls = []
        self._rpc_fn = rpc_fn

    def table(self, name):
        return _StatefulQuery(self, name)

    def rpc(self, name, params):
        self.calls.append(("rpc", name, threading.get_ident()))
        data = self._rpc_fn(name, params) if self._rpc_fn else []
        return SimpleNamespace(execute=lambda: SimpleNamespace(data=data))


def _base_tables():
    return {
        "cohorts": [{"id": CID, "course_id": CRS, "status": "active", "name": "Lớp 1"}],
        "class_assignments": [],
        "class_assignment_items": [],
        "topics": [{"id": TID, "title": "Home", "part": 2, "is_active": True}],
        "topic_questions": [{
            "id": "tq1", "topic_id": TID, "part": 2, "order_num": 1,
            "question_text": "Describe your home.", "question_type": "cue_card",
            "is_active": True, "audio_url": None, "audio_path": None,
            "cue_card_bullets": ["Where"], "cue_card_reflection": None,
        }],
        "speaking_lesson_sets": [{
            "id": SET_ID, "course_id": CRS, "lesson_no": 1, "part": 2,
            "title": "Bộ nói 1", "description": None, "is_active": True,
        }],
        "speaking_lesson_set_questions": [{
            "id": "sq1", "set_id": SET_ID, "order_num": 1, "part": 2,
            "question_text": "Cue card", "question_type": "cue_card",
            "is_active": True, "audio_url": "https://x.test/a.mp3",
            "audio_path": "a.mp3", "topic_label": "Home",
        }],
        "quiz_banks": [{
            "id": BID, "code": "BK1", "title": "Buổi 1", "skill_area": "course",
            "course_id": CRS, "lesson_no": 1, "words_count": 1,
            "is_published": True, "meta": {},
        }],
        "quiz_questions": [{
            "id": "qq1", "bank_id": BID, "type": "mcq",
            "counts_toward_mastery": True, "segments": {}, "audio_url": None,
        }],
        "course_pronunciation_sets": [],
    }


def _wire_common(monkeypatch, db, *, rpc_fn=None):
    monkeypatch.setattr(mod, "require_admin", AsyncMock(return_value=ADMIN))
    monkeypatch.setattr(mod, "supabase_admin", db)
    if rpc_fn is not None:
        db._rpc_fn = rpc_fn


def test_create_and_backfill_run_off_event_loop(monkeypatch):
    db = _StatefulDB(_base_tables(), rpc_fn=lambda _n, _p: [{"quiz_course_bank_assignment_revision": "rev-1"}])
    captured = {}

    def fake_create(_db, **kw):
        captured["cfg"] = kw["content_config"]
        captured["thread"] = threading.get_ident()
        return {"assignment": {"id": AID, "cohort_id": CID}, "student_count": 1, "unactivated_count": 0}

    monkeypatch.setattr(mod, "create_class_assignment", fake_create)
    body = mod.AssignmentCreate(skill="course", title="Buổi 1", content_id=BID, completion_mode="mastery")
    out, _ = run_route(monkeypatch, mod, db, lambda: mod.create_assignment(CID, body, authorization="x"), auth="require_admin")
    assert out["assignment"]["id"] == AID
    # Điều 5: weight snapshot frozen verbatim
    assert "section_counts" in captured["cfg"]
    assert "section_weights" in captured["cfg"]
    assert "weight_policy" in captured["cfg"]
    assert captured["cfg"]["bank_revision"] == "rev-1"

    db2 = FakeDB({"cohorts": _base_tables()["cohorts"], "class_assignments": [{"id": AID, "cohort_id": CID}]})
    monkeypatch.setattr(mod, "backfill_assignment_items", lambda *_a, **_k: {"added": 1})
    out2, calls2 = run_route(
        monkeypatch, mod, db2,
        lambda: mod.backfill_assignment(CID, AID, mod.BackfillBody(), authorization="x"),
        auth="require_admin",
    )
    assert out2 == {"added": 1}
    assert any(tbl == "class_assignments" for _op, tbl in calls2)


@pytest.mark.parametrize("kind, body_kwargs", [
    ("topic", {"skill": "speaking", "title": "Home", "content_id": TID, "part": 2}),
    ("lesson_set", {"skill": "speaking", "kind": "lesson", "title": "Bộ 1", "content_id": SET_ID, "due_days": 3}),
    ("course_no_req", {"skill": "course", "title": "Buổi 1", "content_id": BID, "completion_mode": "mastery"}),
])
def test_condition_7_concurrent_gives_without_request_id_create_one(monkeypatch, kind, body_kwargs):
    """Điều 7: thiếu khoá theo lớp thì hai lượt chen nhau đều qua bước tìm trùng trước khi insert."""
    db = _StatefulDB(_base_tables(), rpc_fn=lambda _n, _p: [{"quiz_course_bank_assignment_revision": "rev-1"}])
    _wire_common(monkeypatch, db)
    if kind == "lesson_set":
        monkeypatch.setattr(mod, "_set_question_ready", lambda _q: True)
    created = []
    created_lock = threading.Lock()

    def slow_create(_db, **kw):
        time.sleep(0.05)
        row = {
            "id": f"a-{len(created) + 1}",
            "cohort_id": kw["cohort_id"],
            "skill": kw["skill"],
            "content_id": kw["content_id"],
            "title": kw["title"],
            "content_config": kw["content_config"],
        }
        with created_lock:
            created.append(row)
            db.tables["class_assignments"].append(row)
        return {"assignment": row, "student_count": 2, "unactivated_count": 0}

    monkeypatch.setattr(mod, "create_class_assignment", slow_create)
    body = mod.AssignmentCreate(**body_kwargs)

    async def both():
        outcomes = await asyncio.gather(
            mod.create_assignment(CID, body, authorization="x"),
            mod.create_assignment(CID, body, authorization="x"),
            return_exceptions=True,
        )
        return outcomes

    outcomes = asyncio.run(both())
    ok = [o for o in outcomes if isinstance(o, dict)]
    errs = [o for o in outcomes if isinstance(o, HTTPException)]
    assert len(ok) == 1 and len(errs) == 1 and errs[0].status_code == 409
    assert len(created) == 1


def test_condition_2_concurrent_gives_with_same_request_id_replay(monkeypatch):
    db = _StatefulDB(_base_tables(), rpc_fn=lambda _n, _p: [{"quiz_course_bank_assignment_revision": "rev-1"}])
    _wire_common(monkeypatch, db)
    req_id = uuid4()
    created = []

    def fake_create(_db, **kw):
        time.sleep(0.03)
        row = {
            "id": "a-req", "cohort_id": CID, "skill": "course",
            "content_id": BID, "title": kw["title"],
            "content_config": kw["content_config"],
            "give_request_id": str(req_id),
        }
        created.append(row)
        db.tables["class_assignments"].append(row)
        return {"assignment": row, "student_count": 2, "unactivated_count": 0}

    monkeypatch.setattr(mod, "create_class_assignment", fake_create)
    monkeypatch.setattr(
        mod, "_existing_grammar_give",
        lambda _cid, gid, _fp, _skill="grammar": (
            {"assignment": db.tables["class_assignments"][0], "replayed": True}
            if db.tables["class_assignments"] and str(gid) == str(req_id) else None
        ),
    )
    body = mod.AssignmentCreate(
        skill="course", title="Buổi 1", content_id=BID,
        completion_mode="mastery", give_request_id=req_id,
    )

    async def both():
        return await asyncio.gather(
            mod.create_assignment(CID, body, authorization="x"),
            mod.create_assignment(CID, body, authorization="x"),
        )

    r1, r2 = asyncio.run(both())
    assert len(created) == 1
    assert r1["assignment"]["id"] == "a-req" and r2["assignment"]["id"] == "a-req"
    assert sum(1 for r in (r1, r2) if r.get("replayed")) == 1


def test_condition_8_course_bank_revision_change_returns_409(monkeypatch):
    revs = iter(["rev-1", "rev-2"])
    db = _StatefulDB(_base_tables(), rpc_fn=lambda _n, _p: [{"quiz_course_bank_assignment_revision": next(revs)}])
    _wire_common(monkeypatch, db)
    monkeypatch.setattr(mod, "create_class_assignment", lambda *_a, **_k: pytest.fail("must not insert"))
    body = mod.AssignmentCreate(skill="course", title="Buổi 1", content_id=BID, completion_mode="mastery")
    with pytest.raises(HTTPException) as exc:
        asyncio.run(mod.create_assignment(CID, body, authorization="x"))
    assert exc.value.status_code == 409
    assert exc.value.detail == "Bộ bài tập vừa được cập nhật. Hãy tải lại và giao bản mới nhất."


def test_condition_4_backfill_twice_produces_no_duplicate_items(monkeypatch):
    db = _StatefulDB({
        "cohorts": _base_tables()["cohorts"],
        "class_assignments": [{"id": AID, "cohort_id": CID}],
        "class_assignment_items": [],
    })
    _wire_common(monkeypatch, db)
    guard = threading.Lock()

    def idempotent_backfill(_db, *, assignment_id, student_ids=None):
        added = 0
        with guard:
            time.sleep(0.02)
            existing = {(r["assignment_id"], r["student_id"]) for r in db.tables["class_assignment_items"]}
            for sid in (student_ids or ["s1"]):
                if (assignment_id, sid) not in existing:
                    db.tables["class_assignment_items"].append({"assignment_id": assignment_id, "student_id": sid})
                    added += 1
        return {"added": added}

    monkeypatch.setattr(mod, "backfill_assignment_items", idempotent_backfill)

    async def both():
        return await asyncio.gather(
            mod.backfill_assignment(CID, AID, mod.BackfillBody(student_ids=["s1"]), authorization="x"),
            mod.backfill_assignment(CID, AID, mod.BackfillBody(student_ids=["s1"]), authorization="x"),
        )

    out = asyncio.run(both())
    assert sorted(r["added"] for r in out) == [0, 1]
    assert len(db.tables["class_assignment_items"]) == 1


@pytest.mark.parametrize("err, expected_status, expected_msg", [
    (EmptyRosterError("Lớp chưa có học viên."), 400, "Lớp chưa có học viên."),
    (CourseBankChangedError("Đề đã đổi."), 409, "Đề đã đổi."),
    (RuntimeError("boom"), 500, "Lỗi khi giao bài. Vui lòng thử lại."),
])
def test_conditions_1_and_6_mid_failure_keeps_error_and_leaves_no_rows(monkeypatch, err, expected_status, expected_msg):
    db = _StatefulDB(_base_tables(), rpc_fn=lambda _n, _p: [{"quiz_course_bank_assignment_revision": "rev-1"}])
    _wire_common(monkeypatch, db)

    def fail_create(*_a, **_k):
        raise err

    monkeypatch.setattr(mod, "create_class_assignment", fail_create)
    body = mod.AssignmentCreate(skill="course", title="Buổi 1", content_id=BID, completion_mode="mastery")
    with pytest.raises(HTTPException) as exc:
        asyncio.run(mod.create_assignment(CID, body, authorization="x"))
    assert exc.value.status_code == expected_status
    assert exc.value.detail == expected_msg
    assert db.tables["class_assignments"] == []


def test_lock_normalizes_uuid_case_and_survives_cancellation(monkeypatch):
    uid_lower = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
    uid_upper = uid_lower.upper()

    tables = _base_tables()
    tables["cohorts"] = [{"id": uid_lower, "course_id": CRS, "status": "active", "name": "Lớp U"}]
    db = _StatefulDB(tables, rpc_fn=lambda _n, _p: [{"quiz_course_bank_assignment_revision": "rev-1"}])
    _wire_common(monkeypatch, db)
    started = threading.Event()
    release = threading.Event()
    created = []

    def slow_create(_db, **kw):
        started.set()
        release.wait(timeout=2.0)
        row = {
            "id": f"a-{len(created) + 1}",
            "cohort_id": uid_lower,
            "skill": kw["skill"],
            "content_id": kw["content_id"],
            "title": kw["title"],
            "content_config": kw["content_config"],
        }
        created.append(row)
        db.tables["class_assignments"].append(row)
        return {"assignment": row, "student_count": 1, "unactivated_count": 0}

    monkeypatch.setattr(mod, "create_class_assignment", slow_create)
    body = mod.AssignmentCreate(skill="speaking", title="Home", content_id=TID, part=2)

    async def run():
        assert mod._cohort_give_lock(uid_lower) is mod._cohort_give_lock(uid_upper)
        t1 = asyncio.create_task(mod.create_assignment(uid_lower, body, authorization="x"))
        while not started.is_set():
            await asyncio.sleep(0.005)
        t1.cancel()
        with pytest.raises(asyncio.CancelledError):
            await t1
        # Retry with uppercase UUID while t1's worker thread is still running.
        t2 = asyncio.create_task(mod.create_assignment(uid_upper, body, authorization="x"))
        await asyncio.sleep(0.02)
        assert not t2.done(), "retry must wait for shielded lock until worker thread finishes"
        release.set()
        with pytest.raises(HTTPException) as exc:
            await t2
        assert exc.value.status_code == 409
        # Let shielded task finish before event loop closes.
        if mod._inflight_give_tasks:
            await asyncio.gather(*list(mod._inflight_give_tasks), return_exceptions=True)

    asyncio.run(run())
    assert len(created) == 1
