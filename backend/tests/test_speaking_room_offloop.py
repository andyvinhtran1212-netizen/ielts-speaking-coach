"""Phòng Speaking: mở phiên, lấy câu hỏi, đọc câu hỏi, nộp phiên không đọc DB trên vòng sự kiện."""

from __future__ import annotations

import threading
import uuid
from types import SimpleNamespace

import pytest
from fastapi import BackgroundTasks, HTTPException

from routers import questions, sessions, tts
from offloop_harness import SID, USER, FakeDB, recorder, run_route


FUTURE = "2099-01-01T00:00:00+00:00"


def _session(**over):
    return {"id": SID, "user_id": USER["id"], "part": 1, "topic": "Home", "mode": "practice",
            "status": "in_progress", "class_assignment_item_id": None, "sitting_id": None,
            "resume_expires_at": FUTURE, **over}


def test_open_session(monkeypatch):
    db = FakeDB({"sessions": [_session()], "questions": [{"id": "q1", "order_num": 1}]})
    monkeypatch.setattr(sessions.retention_policy, "content_window", lambda _u: None)
    monkeypatch.setattr(sessions, "_eligible_for_previous_same_topic", lambda _s: False)
    out, calls = run_route(monkeypatch, sessions, db,
                      lambda: sessions.get_session(SID, BackgroundTasks(), authorization="x"))
    assert out["session_id"] == SID and out["question_lookup_failed"] is False
    assert calls == [("select", "sessions"), ("select", "questions"), ("select", "responses")]


def test_claim_speaking_renderer(monkeypatch):
    db = FakeDB(rpcs={"fn_claim_session_renderer_affinity": [{"renderer_affinity": "next"}]})
    out, _ = run_route(monkeypatch, sessions, db, lambda: sessions.claim_renderer_affinity(
        uuid.UUID(SID), SimpleNamespace(renderer_affinity="next"), authorization="x"))
    assert out["renderer_affinity"] == "next"


def test_generate_returns_the_existing_set(monkeypatch):
    db = FakeDB({"sessions": [_session()], "questions": [{"id": "q1", "order_num": 1}]})
    seen = []
    monkeypatch.setattr(questions, "require_speaking_entitlement", recorder(seen))
    out, _ = run_route(monkeypatch, questions, db,
                  lambda: questions.generate_questions(SID, authorization="x"))
    assert [q["id"] for q in out] == ["q1"]
    assert seen and threading.get_ident() not in seen


def test_generate_race_loser_returns_the_winners_set(monkeypatch):
    """Hai lần gọi chồng nhau: lệnh ghi thứ hai trùng khoá, trả bộ câu đã có."""
    winner = [{"id": "w1", "order_num": 1, "question_text": "A"}]
    reads = iter([[], winner])

    class Racing(FakeDB):
        def table(self, name):
            query = super().table(name)
            if name == "questions":
                real = query.execute

                def execute():
                    result = real()
                    if query.op == "insert":
                        raise RuntimeError("duplicate key value violates unique constraint 23505")
                    result.data = next(reads)
                    return result
                query.execute = execute
            return query

    db = Racing({"sessions": [_session()]})
    monkeypatch.setattr(questions, "require_speaking_entitlement", lambda *_a: None)
    monkeypatch.setattr(questions, "_is_unique_violation", lambda _e: True)
    monkeypatch.setattr(questions, "_load_from_library", lambda *_a: [{"order_num": 1}])

    async def no_ai(*_a, **_k):
        raise AssertionError("không được gọi AI")
    monkeypatch.setattr(questions, "generate_part1_questions", no_ai)
    out, _ = run_route(monkeypatch, questions, db,
                  lambda: questions.generate_questions(SID, authorization="x"))
    assert [q["id"] for q in out] == ["w1"]


def test_complete_records_the_class_hand_in_after_the_update(monkeypatch):
    db = FakeDB({"sessions": [_session(class_assignment_item_id="item-1")]})
    order = []

    async def open_class(_s):
        return None
    monkeypatch.setattr(sessions, "refuse_if_class_session_archived", open_class)
    monkeypatch.setattr(sessions, "_compute_session_bands",
                        lambda _s: {"overall_band": 6.0, "band_fc": 6.0})
    monkeypatch.setattr(sessions, "_record_class_submission", lambda row: order.append(
        (threading.get_ident(), row["status"], db.calls[-1][0])))
    out, _ = run_route(monkeypatch, sessions, db,
                  lambda: sessions.complete_session(SID, authorization="x"))
    assert out["status"] == "completed" and out["overall_band"] == 6.0
    assert [(s, last) for _t, s, last in order] == [("completed", "update")]
    assert order[0][0] != threading.get_ident()


def test_tts_checks_activation_then_session_then_entitlement(monkeypatch):
    db, order = FakeDB({"sessions": [_session()]}), []
    monkeypatch.setattr(tts, "_throttle_ip", lambda _r: None)
    monkeypatch.setattr(tts.activation_gate, "ensure_account_active",
                        lambda _u: order.append(("active", threading.get_ident())))

    def no_right(_u, session):
        order.append((session["id"], threading.get_ident()))
        raise HTTPException(403, "no")
    monkeypatch.setattr(tts, "require_speaking_entitlement", no_right)

    async def call():
        with pytest.raises(HTTPException) as exc:
            await tts.text_to_speech(tts.TTSRequest(session_id=SID), authorization="x")
        return exc.value.status_code
    status, _ = run_route(monkeypatch, tts, db, call)
    assert status == 403
    assert [name for name, _t in order] == ["active", SID]
    assert threading.get_ident() not in {t for _n, t in order}
