"""Tests for Mục 1191 (D-1552) — SUBMIT-KEY-READ-ONCE-1.

Covers Reading & Listening diagnostic submits:
  - Single read of ``web_explanation_objects`` before grading (3 -> 1)
  - 3-attempt retry (0.3s, 1.0s) off the event loop (concurrent task ticks fast)
  - All-3 failure: 503 with zero writes when no snapshot; still submits when
    frozen snapshot exists (never mixing current rows into snapshot scoring)
  - Policy & seal state read BEFORE CAS finalize write; all-3 failure returns
    safe withheld acknowledgement without leaking scores/answers
  - Zero ``_capture_row`` lookup & zero reads after CAS finalize UPDATE
  - Anonymous & no-explanation tests leave ``_effective_policy`` untouched
"""
from __future__ import annotations

import asyncio
import copy
import time
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from routers import listening as lis
from routers import reading_student as rs
from services import mock_correction_service as mcs
from services import mock_exam_service as mes
from services import mock_paper_policy as mpp


class _Q:
    def __init__(self, db: _FakeDB, table: str):
        self.db = db
        self.table = table
        self.filters: list = []
        self.op = "select"
        self.payload = None
        self.lim: int | None = None

    def select(self, *_a, **_k):
        return self

    def eq(self, col, val):
        if col == "answers":
            import json as _json
            self.filters.append(lambda r, v=val: _json.dumps(r.get("answers") or []) == v)
        else:
            self.filters.append(lambda r, c=col, v=val: str(r.get(c)) == str(v))
        return self

    def in_(self, col, vals):
        allowed = {str(v) for v in vals}
        self.filters.append(lambda r, c=col, a=allowed: str(r.get(c)) in a)
        return self

    def gt(self, col, val):
        self.filters.append(lambda r, c=col, v=val: str(r.get(c)) > str(v))
        return self

    def is_(self, *_a):
        return self

    def order(self, *_a, **_k):
        return self

    def limit(self, n: int):
        self.lim = n
        return self

    def update(self, payload):
        self.op = "update"
        self.payload = payload
        return self

    def upsert(self, payload, **_k):
        self.op = "upsert"
        self.payload = payload
        return self

    def insert(self, payload, **_k):
        self.op = "insert"
        self.payload = payload
        return self

    def execute(self):
        self.db.log.append((self.op, self.table))
        if self.op == "select":
            cnt = self.db.select_counts.get(self.table, 0) + 1
            self.db.select_counts[self.table] = cnt
            if (self.table, cnt) in self.db.fail_selects or self.table in self.db.fail_all_selects:
                raise RuntimeError(f"57014 canceling statement on {self.table}#{cnt}")
        rows = [r for r in self.db.data.get(self.table, []) if all(f(r) for f in self.filters)]
        if self.op == "update":
            updated = []
            for r in rows:
                r.update(self.payload)
                updated.append(copy.deepcopy(r))
            return SimpleNamespace(data=updated, count=len(updated))
        if self.op in ("upsert", "insert"):
            items = self.payload if isinstance(self.payload, list) else [self.payload]
            self.db.data.setdefault(self.table, []).extend(copy.deepcopy(items))
            return SimpleNamespace(data=copy.deepcopy(items), count=len(items))
        out = copy.deepcopy(rows[: self.lim] if self.lim else rows)
        return SimpleNamespace(data=out, count=len(out))


class _FakeDB:
    def __init__(self, data: dict, *, fail_selects=(), fail_all_selects=()):
        self.data = copy.deepcopy(data)
        self.fail_selects = set(fail_selects)
        self.fail_all_selects = set(fail_all_selects)
        self.select_counts: dict[str, int] = {}
        self.log: list[tuple[str, str]] = []

    def table(self, name: str) -> _Q:
        return _Q(self, name)

    def rpc(self, name: str, _params):
        self.log.append(("rpc", name))
        return SimpleNamespace(execute=lambda: SimpleNamespace(data={"allowed": True}))


def _reading_seed(*, user_id: str | None = "u1", with_expl: bool = True, sitting_id: str | None = None) -> dict:
    now = datetime.now(timezone.utc)
    data = {
        "reading_test_attempts": [{
            "id": "a1",
            "user_id": user_id,
            "test_id": "t1",
            "sitting_id": sitting_id,
            "status": "in_progress",
            "started_at": (now - timedelta(minutes=10)).isoformat(),
            "resume_expires_at": (now + timedelta(hours=1)).isoformat(),
            "attempt_purpose": "practice",
            "scoring_policy": "diagnostic",
        }],
        "reading_tests": [{
            "id": "t1",
            "test_id": "FAKE",
            "time_limit_minutes": 60,
            "module": "academic",
            "web_explanation_mode": "immediate_after_capture",
            "public_practice_enabled": True,
        }],
        "reading_passages": [{"id": "p1", "passage_order": 1, "test_id": "t1", "library": "l3_test"}],
        "reading_questions": [{
            "q_num": 1,
            "question_type": "sentence_completion",
            "prompt": "x",
            "payload": {},
            "answer": {"answer": "fake one"},
            "skill_tag": "x",
            "explanation": None,
            "passage_id": "p1",
        }],
        "reading_attempt_answers": [{"attempt_id": "a1", "q_num": 1, "user_answer": "fake two"}],
        "web_explanation_objects": ([{
            "object_id": "o1",
            "question_number": 1,
            "content_version": "v1",
            "reading_test_id": "t1",
            "is_current": True,
            "payload": {
                "audit": {"release_adjudication": {"override_version": "cambridge-release-overrides/1.0"}},
                "item": {"answer": {"canonical": "fake one", "accepted_forms": ["fake one", "fake two"]}},
            },
            "rights_status": "x",
            "editorial_status": "x",
            "serving_status": "x",
        }] if with_expl else []),
    }
    if sitting_id:
        data["mock_exam_sittings"] = [{"id": sitting_id, "mock_exam_id": "me1", "status": "in_progress", "sealed": True}]
        data["mock_exams"] = [{
            "id": "me1",
            "web_explanation_mode": "with_result",
            "post_test_capture_required": True,
        }]
    return data


def _reading_patch(monkeypatch, db: _FakeDB, *, snapshot=None):
    monkeypatch.setattr(rs, "supabase_admin", db)
    monkeypatch.setattr(mcs, "supabase_admin", db)
    monkeypatch.setattr(mes, "supabase_admin", db)
    monkeypatch.setattr(rs, "bind_owned_attempt", lambda *_a, **_k: None)
    monkeypatch.setattr(rs, "note_persisted_exam_result", lambda *_a, **_k: None)
    monkeypatch.setattr(mpp, "guard_owned_attempt", lambda *_a, **_k: None)
    monkeypatch.setattr(mpp, "load_marking_snapshot", lambda *_a, **_k: snapshot)
    monkeypatch.setattr(
        mpp,
        "frozen_answer_key",
        lambda *_a, **_k: (snapshot["answer_key"] if snapshot else None),
    )


def _assert_learner_reads_the_submit_message(exc: HTTPException) -> None:
    """What the app's 5xx handler lets through, not what the route raised."""
    from services.errors import safe_detail

    assert safe_detail(exc.status_code, exc.detail)["message"] == (
        "Chưa nộp được bài. Câu trả lời vẫn còn, bạn bấm nộp lại.")


def test_reading_reads_explanations_once_and_zero_reads_after_finalize(monkeypatch):
    monkeypatch.setattr(time, "sleep", lambda _s: None)
    db = _FakeDB(_reading_seed())
    _reading_patch(monkeypatch, db)

    out = rs._submit_reading_test_attempt_sync("a1", rs._SubmitRequest(answers=[]), {"id": "u1"}, None)
    assert out["post_test_capture_required"] is True
    assert out["result_withheld"] is True
    assert db.select_counts["web_explanation_objects"] == 1
    assert db.select_counts.get("mock_post_test_captures", 0) == 0
    assert db.data["reading_test_attempts"][0]["score"] == 1
    assert db.data["mock_item_attempts"][0]["object_id"] == "o1"

    # Zero SELECT calls after the CAS UPDATE on reading_test_attempts
    upd_idx = next(i for i, (op, tbl) in enumerate(db.log) if op == "update" and tbl == "reading_test_attempts")
    assert all(op != "select" for op, _tbl in db.log[upd_idx + 1 :])


def test_sealed_reading_submit_keeps_its_receipt_and_reads_nothing_after_finalize(monkeypatch):
    db = _FakeDB(_reading_seed(sitting_id="sit-1"))
    _reading_patch(monkeypatch, db)

    out = rs._submit_reading_test_attempt_sync("a1", rs._SubmitRequest(answers=[]), {"id": "u1"}, None)
    assert out["received"] is True and out["sealed"] is True and out["sitting_id"] == "sit-1"
    assert out["post_test_capture_required"] is True
    assert "score" not in out and "per_question" not in out
    upd_idx = next(i for i, (op, tbl) in enumerate(db.log) if op == "update" and tbl == "reading_test_attempts")
    assert all(op != "select" for op, _tbl in db.log[upd_idx + 1 :])


@pytest.mark.parametrize("fail_attempts", [(1,), (1, 2)])
def test_reading_retries_transient_explanation_read_and_matches_clean_run(monkeypatch, fail_attempts):
    sleeps: list[float] = []
    monkeypatch.setattr(time, "sleep", sleeps.append)
    db = _FakeDB(_reading_seed(), fail_selects={("web_explanation_objects", n) for n in fail_attempts})
    _reading_patch(monkeypatch, db)

    out = rs._submit_reading_test_attempt_sync("a1", rs._SubmitRequest(answers=[]), {"id": "u1"}, None)
    assert out["post_test_capture_required"] is True
    assert db.data["reading_test_attempts"][0]["score"] == 1
    assert db.data["mock_item_attempts"][0]["object_id"] == "o1"
    assert db.select_counts["web_explanation_objects"] == len(fail_attempts) + 1
    assert sleeps == list((0.3, 1.0)[: len(fail_attempts)])


def test_reading_all_three_explanation_failures_503_no_write_then_replay_succeeds(monkeypatch):
    monkeypatch.setattr(time, "sleep", lambda _s: None)
    db = _FakeDB(_reading_seed(), fail_all_selects={"web_explanation_objects"})
    _reading_patch(monkeypatch, db)

    with pytest.raises(HTTPException) as exc_info:
        rs._submit_reading_test_attempt_sync("a1", rs._SubmitRequest(answers=[]), {"id": "u1"}, None)
    assert exc_info.value.status_code == 503
    assert "reading_reimport_in_progress" not in str(exc_info.value.detail)
    _assert_learner_reads_the_submit_message(exc_info.value)
    assert db.data["reading_test_attempts"][0]["status"] == "in_progress"
    assert not any(op in ("update", "upsert", "insert") for op, _ in db.log)
    assert db.select_counts["web_explanation_objects"] == 3

    # Clear fault and replay -> grades cleanly
    db.fail_all_selects.clear()
    out = rs._submit_reading_test_attempt_sync("a1", rs._SubmitRequest(answers=[]), {"id": "u1"}, None)
    assert out["post_test_capture_required"] is True
    assert db.data["reading_test_attempts"][0]["status"] == "submitted"
    assert db.data["reading_test_attempts"][0]["score"] == 1


def test_reading_with_snapshot_submits_even_when_explanation_reads_fail_and_never_mixes(monkeypatch):
    monkeypatch.setattr(time, "sleep", lambda _s: None)
    snapshot = {
        "paper_row": {"id": "t1", "time_limit_minutes": 60, "module": "academic"},
        "answer_key": [{"q_num": 1, "question_type": "sentence_completion", "answer": "wrong snap", "passage_order": 1}],
    }
    # Current explanation rows accept "fake two", snapshot rejects "fake two" -> score MUST stay 0!
    db_mix = _FakeDB(_reading_seed())
    _reading_patch(monkeypatch, db_mix, snapshot=snapshot)
    rs._submit_reading_test_attempt_sync("a1", rs._SubmitRequest(answers=[]), {"id": "u1"}, None)
    assert db_mix.data["reading_test_attempts"][0]["score"] == 0

    # All 3 explanation reads fail with snapshot -> still submits using snapshot key!
    snap_ok = {
        "paper_row": {"id": "t1", "time_limit_minutes": 60, "module": "academic"},
        "answer_key": [{"q_num": 1, "question_type": "sentence_completion", "answer": "fake two", "passage_order": 1}],
    }
    db_fail = _FakeDB(_reading_seed(), fail_all_selects={"web_explanation_objects"})
    _reading_patch(monkeypatch, db_fail, snapshot=snap_ok)
    rs._submit_reading_test_attempt_sync("a1", rs._SubmitRequest(answers=[]), {"id": "u1"}, None)
    assert db_fail.data["reading_test_attempts"][0]["status"] == "submitted"
    assert db_fail.data["reading_test_attempts"][0]["score"] == 1


def test_reading_policy_and_seal_failure_still_submit_withheld(monkeypatch):
    monkeypatch.setattr(time, "sleep", lambda _s: None)
    # Policy fails all 3 times
    # Read 1 is the paper row; every policy read fails, before and after the write.
    db1 = _FakeDB(_reading_seed(), fail_selects={("reading_tests", n) for n in range(2, 10)})
    _reading_patch(monkeypatch, db1)
    out1 = rs._submit_reading_test_attempt_sync("a1", rs._SubmitRequest(answers=[]), {"id": "u1"}, None)
    assert db1.data["reading_test_attempts"][0]["status"] == "submitted"
    assert db1.data["reading_test_attempts"][0]["score"] == 1
    assert out1["result_withheld"] is True
    # The player draws any body without the confidence step as a 0/0 result.
    assert out1["attempt_id"] == "a1" and out1["post_test_capture_required"] is True
    assert out1["question_states"] == [{"question_number": 1, "blank": False}]
    assert "score" not in out1 and "per_question" not in out1 and "band_estimate" not in out1

    # Seal lookup fails all 3 times on sitting_id attempt
    db2 = _FakeDB(_reading_seed(sitting_id="sit-1"), fail_all_selects={"mock_exam_sittings"})
    _reading_patch(monkeypatch, db2)
    out2 = rs._submit_reading_test_attempt_sync("a1", rs._SubmitRequest(answers=[]), {"id": "u1"}, None)
    assert db2.data["reading_test_attempts"][0]["status"] == "submitted"
    assert out2["received"] is True and out2["sealed"] is True and out2["result_withheld"] is True
    assert "score" not in out2 and "per_question" not in out2


def test_anonymous_and_no_explanation_skip_policy_read(monkeypatch):
    monkeypatch.setattr(time, "sleep", lambda _s: None)
    called_policy = []
    monkeypatch.setattr(mcs, "_effective_policy", lambda *_a, **_k: called_policy.append(1) or {})

    db_anon = _FakeDB(_reading_seed(user_id=None))
    _reading_patch(monkeypatch, db_anon)
    orig_fetch = rs._fetch_attempt_owned
    monkeypatch.setattr(rs, "_fetch_attempt_owned", lambda *_a, **_k: db_anon.data["reading_test_attempts"][0])
    out_anon = rs._submit_reading_test_attempt_sync("a1", rs._SubmitRequest(answers=[]), None, "anon-tok")
    assert out_anon["score"] == 1
    assert called_policy == []

    monkeypatch.setattr(rs, "_fetch_attempt_owned", orig_fetch)
    db_no_expl = _FakeDB(_reading_seed(with_expl=False))
    _reading_patch(monkeypatch, db_no_expl)
    out_no_expl = rs._submit_reading_test_attempt_sync("a1", rs._SubmitRequest(answers=[]), {"id": "u1"}, None)
    assert out_no_expl["score"] == 0
    assert called_policy == []


def test_listening_reads_once_retries_and_withholds_on_policy_failure(monkeypatch):
    monkeypatch.setattr(time, "sleep", lambda _s: None)
    now = datetime.now(timezone.utc)

    def _lis_seed():
        return {
            "listening_test_attempts": [{
                "id": "la1",
                "user_id": "u1",
                "test_id": "lt1",
                "status": "in_progress",
                "started_at": (now - timedelta(minutes=5)).isoformat(),
                "resume_expires_at": (now + timedelta(hours=1)).isoformat(),
                "scoring_policy": "diagnostic",
                "answers": [{"q_num": 1, "user_answer": "fake two"}],
            }],
            "listening_tests": [{
                "id": "lt1",
                "web_explanation_mode": "immediate_after_capture",
                "public_practice_enabled": True,
            }],
            "listening_content": [{"id": "lc1", "test_id": "lt1"}],
            "listening_exercises": [{
                "content_id": "lc1",
                "payload": {
                    "template_kind": "sentence_completion",
                    "answers": [{"q_num": 1, "answer": "fake one"}],
                },
            }],
            "web_explanation_objects": [{
                "object_id": "lo1",
                "question_number": 1,
                "content_version": "v1",
                "listening_test_id": "lt1",
                "is_current": True,
                "payload": {
                    "audit": {"release_adjudication": {"override_version": "cambridge-release-overrides/1.0"}},
                    "item": {"answer": {"canonical": "fake one", "accepted_forms": ["fake one", "fake two"]}},
                },
            }],
        }

    async def _fake_auth(_a):
        return {"id": "u1"}

    async def _fake_ablock(*_a, **_k):
        return None

    from routers.listening import _common as lis_common
    monkeypatch.setattr(lis, "_require_auth", _fake_auth)
    monkeypatch.setattr(lis, "ablock_new_work_unless_resuming", _fake_ablock)
    monkeypatch.setattr(lis.blackeye, "attempt_is_blackeye", lambda *_a, **_k: False)
    monkeypatch.setattr(lis, "require_class_attempt_accepts_work", lambda *_a, **_k: None)
    monkeypatch.setattr(lis, "note_persisted_exam_result", lambda *_a, **_k: None)
    monkeypatch.setattr(lis, "bind_owned_attempt", lambda *_a, **_k: None)
    monkeypatch.setattr(mpp, "guard_owned_attempt", lambda *_a, **_k: None)
    monkeypatch.setattr(mpp, "load_marking_snapshot", lambda *_a, **_k: None)
    monkeypatch.setattr(mpp, "frozen_answer_key", lambda *_a, **_k: None)

    db = _FakeDB(_lis_seed(), fail_selects={("web_explanation_objects", 1)})
    monkeypatch.setattr(lis, "supabase_admin", db)
    monkeypatch.setattr(lis_common, "supabase_admin", db)
    monkeypatch.setattr(mcs, "supabase_admin", db)
    out = asyncio.run(lis.submit_listening_test_attempt("la1", authorization="Bearer tok"))
    assert out["post_test_capture_required"] is True
    assert db.select_counts["web_explanation_objects"] == 2
    assert db.select_counts.get("mock_post_test_captures", 0) == 0
    upd_idx = next(i for i, (op, tbl) in enumerate(db.log) if op == "update" and tbl == "listening_test_attempts")
    assert all(op != "select" for op, _tbl in db.log[upd_idx + 1 :])

    # Policy fails all 3 -> still committed, withheld receipt
    db_pol = _FakeDB(_lis_seed(), fail_all_selects={"listening_tests"})
    monkeypatch.setattr(lis, "supabase_admin", db_pol)
    monkeypatch.setattr(lis_common, "supabase_admin", db_pol)
    monkeypatch.setattr(mcs, "supabase_admin", db_pol)
    out_pol = asyncio.run(lis.submit_listening_test_attempt("la1", authorization="Bearer tok"))
    assert db_pol.data["listening_test_attempts"][0]["status"] == "submitted"
    assert out_pol["result_withheld"] is True
    assert out_pol["attempt_id"] == "la1" and out_pol["post_test_capture_required"] is True
    assert [row["question_number"] for row in out_pol["question_states"]] == [1]
    assert "score" not in out_pol and "per_question" not in out_pol

    # All 3 explanation reads fail (no snapshot) -> 503, zero writes
    db_503 = _FakeDB(_lis_seed(), fail_all_selects={"web_explanation_objects"})
    monkeypatch.setattr(lis, "supabase_admin", db_503)
    monkeypatch.setattr(lis_common, "supabase_admin", db_503)
    monkeypatch.setattr(mcs, "supabase_admin", db_503)
    with pytest.raises(HTTPException) as exc_info:
        asyncio.run(lis.submit_listening_test_attempt("la1", authorization="Bearer tok"))
    assert exc_info.value.status_code == 503
    _assert_learner_reads_the_submit_message(exc_info.value)
    assert db_503.data["listening_test_attempts"][0]["status"] == "in_progress"
    assert not any(op in ("update", "upsert", "insert") for op, _ in db_503.log)


def test_retry_sleep_does_not_block_event_loop(monkeypatch):
    """While explanation lookup sleeps 0.3s + 1.0s in a worker thread, event loop ticks freely."""
    db = _FakeDB(_reading_seed(), fail_selects={("web_explanation_objects", 1)})
    _reading_patch(monkeypatch, db)

    async def _run():
        ticks = 0
        stop = False

        async def _ticker():
            nonlocal ticks
            while not stop:
                await asyncio.sleep(0.05)
                ticks += 1

        t_task = asyncio.create_task(_ticker())
        out = await asyncio.to_thread(
            rs._submit_reading_test_attempt_sync, "a1", rs._SubmitRequest(answers=[]), {"id": "u1"}, None,
        )
        stop = True
        await t_task
        return out, ticks

    out, ticks = asyncio.run(_run())
    assert out["post_test_capture_required"] is True
    assert ticks >= 3  # 0.3s retry sleep ran off-loop so ticker kept firing
