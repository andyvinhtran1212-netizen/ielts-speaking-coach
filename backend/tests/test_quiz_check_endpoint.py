"""SERVERCHECK-0108 T001 & T003: /api/quiz/sessions/{id}/check and derived bank fields."""

from __future__ import annotations

from unittest.mock import patch
from uuid import uuid4

from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from models.grammar_quiz_revisions import QuizCheckBody, QuizCheckResponse, StudentQuizQuestion
from routers import quiz
from services import grammar_quiz_session, quiz_service


USER = "11111111-1111-1111-1111-111111111111"
OTHER = "22222222-2222-2222-2222-222222222222"
BANK = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"
SESS = "55555555-5555-5555-5555-555555555555"
OTHER_SESS = "66666666-6666-6666-6666-666666666666"


class _FakeQuery:
    def __init__(self, db: "_FakeDB", table: str):
        self.db = db
        self.table = table
        self.op = "select"
        self.filters: list[tuple[str, object]] = []
        self.payload = None
        self.limit_n: int | None = None

    def select(self, *_a, **_k):
        self.op = "select"
        return self

    def upsert(self, rows, **_k):
        self.op = "upsert"
        self.payload = rows
        return self

    def eq(self, col, val):
        self.filters.append((col, val))
        return self

    def limit(self, n):
        self.limit_n = n
        return self

    def _matches(self, row: dict) -> bool:
        return all(str(row.get(c)) == str(v) for c, v in self.filters)

    def execute(self):
        if self.op == "select":
            self.db.reads.append((self.table, list(self.filters)))
            rows = [dict(r) for r in self.db.tables.get(self.table, []) if self._matches(r)]
            if self.limit_n is not None:
                rows = rows[: self.limit_n]
            return type("Resp", (), {"data": rows})()
        if self.op == "upsert":
            self.db.writes.append((self.table, self.payload))
            if self.db.simulate_empty_upsert:
                return type("Resp", (), {"data": []})()
            inserted = []
            existing_ids = {str(r.get("client_id")) for r in self.db.tables["quiz_attempts"]}
            for row in self.payload:
                if str(row.get("client_id")) in existing_ids:
                    continue
                self.db.tables["quiz_attempts"].append(dict(row))
                inserted.append(dict(row))
            return type("Resp", (), {"data": inserted})()
        raise AssertionError(f"unsupported op {self.op}")


class _FakeDB:
    def __init__(self, *, session=None, bank=None, questions=None, attempts=None, items=None, assignments=None):
        self.tables = {
            "quiz_sessions": [session] if session else [],
            "quiz_banks": [bank] if bank else [],
            "quiz_questions": list(questions or []),
            "quiz_attempts": list(attempts or []),
            "class_assignment_items": list(items or []),
            "class_assignments": list(assignments or []),
        }
        self.reads: list[tuple[str, list]] = []
        self.writes: list[tuple[str, object]] = []
        self.simulate_empty_upsert = False

    def table(self, name: str):
        return _FakeQuery(self, name)


def _client(monkeypatch):
    async def gate(token):
        if token == "Bearer learner":
            return {"id": USER}
        raise HTTPException(401, "unauthorized")

    monkeypatch.setattr(quiz, "get_supabase_user", gate)
    app = FastAPI()
    app.include_router(quiz.router)
    return TestClient(app)


def _mcq_question(**over):
    return {
        "bank_id": BANK,
        "qid": "Q1",
        "item_key": "item-1",
        "skill": "grammar",
        "type": "mcq",
        "subtype": "A1",
        "input": "choice",
        "options": ["opt A", "opt B", "opt C"],
        "answer": 1,
        "accept": None,
        "explain": "Because opt B.",
        "why_wrong": {"0": "trap A", "2": "trap C"},
        **over,
    }


def _text_question(**over):
    return {
        "bank_id": BANK,
        "qid": "T1",
        "item_key": "item-t",
        "skill": "grammar",
        "type": "gap_text",
        "subtype": "T1",
        "input": "text",
        "options": None,
        "answer": None,
        "accept": ["Environment"],
        "explain": "Exact word: Environment.",
        "why_wrong": None,
        **over,
    }


def _session(**over):
    return {
        "id": SESS,
        "user_id": USER,
        "bank_id": BANK,
        "ended_at": None,
        "ended_by": None,
        "class_assignment_item_id": None,
        "grammar_reset_at": None,
        **over,
    }


def _bank(**over):
    return {
        "id": BANK,
        "skill_area": "grammar",
        "meta": {},
        "is_published": True,
        **over,
    }


def test_models_forbid_extra_fields():
    assert QuizCheckBody.model_config.get("extra") == "forbid"
    assert QuizCheckResponse.model_config.get("extra") == "forbid"
    assert {"answer_word_count", "text_match_eligible"} <= set(StudentQuizQuestion.model_fields)


def test_check_legacy_stores_attempt_before_revealing_picked_trap_only(monkeypatch):
    db = _FakeDB(session=_session(), bank=_bank(), questions=[_mcq_question()])
    kp_calls = []
    cid = str(uuid4())
    client = _client(monkeypatch)

    with (
        patch.object(quiz_service, "supabase_admin", db),
        patch.object(quiz_service, "_record_quiz_kp_evidence", side_effect=lambda *a: kp_calls.append(a)),
    ):
        resp = client.post(
            f"/api/quiz/sessions/{SESS}/check",
            headers={"Authorization": "Bearer learner"},
            json={"client_id": cid, "qid": "Q1", "answer_given": "0", "response_time_ms": 1234.6},
        )

    assert resp.status_code == 200
    body = resp.json()
    assert body == {
        "client_id": cid,
        "qid": "Q1",
        "is_correct": False,
        "corrected": None,
        "answer": 1,
        "accept": None,
        "explain": "Because opt B.",
        "why_wrong": "trap A",
        "replayed": False,
    }
    assert len(db.writes) == 1
    stored = db.tables["quiz_attempts"][0]
    assert stored["item_key"] == "item-1"
    assert stored["skill"] == "grammar"
    assert stored["type"] == "mcq"
    assert stored["response_time_ms"] == 1235
    assert len(kp_calls) == 1


def test_check_text_typo_tolerant_and_exact_policy(monkeypatch):
    db_fuzzy = _FakeDB(session=_session(), bank=_bank(meta={}), questions=[_text_question()])
    db_exact = _FakeDB(
        session=_session(),
        bank=_bank(meta={"text_match_by_qid": {"T1": "exact"}}),
        questions=[_text_question()],
    )
    client = _client(monkeypatch)

    with (
        patch.object(quiz_service, "supabase_admin", db_fuzzy),
        patch.object(quiz_service, "_record_quiz_kp_evidence"),
    ):
        r1 = client.post(
            f"/api/quiz/sessions/{SESS}/check",
            headers={"Authorization": "Bearer learner"},
            json={"client_id": str(uuid4()), "qid": "T1", "answer_given": "enviroment"},
        )
    assert r1.status_code == 200
    assert r1.json()["is_correct"] is True
    assert r1.json()["corrected"] == "Environment"

    with (
        patch.object(quiz_service, "supabase_admin", db_exact),
        patch.object(quiz_service, "_record_quiz_kp_evidence"),
    ):
        r2 = client.post(
            f"/api/quiz/sessions/{SESS}/check",
            headers={"Authorization": "Bearer learner"},
            json={"client_id": str(uuid4()), "qid": "T1", "answer_given": "enviroment"},
        )
    assert r2.status_code == 200
    assert r2.json()["is_correct"] is False
    assert r2.json()["corrected"] is None


def test_check_ownership_foreign_and_missing_return_404_with_no_key(monkeypatch):
    db = _FakeDB(session=_session(user_id=OTHER), bank=_bank(), questions=[_mcq_question()])
    client = _client(monkeypatch)
    with patch.object(quiz_service, "supabase_admin", db):
        r_foreign = client.post(
            f"/api/quiz/sessions/{SESS}/check",
            headers={"Authorization": "Bearer learner"},
            json={"client_id": str(uuid4()), "qid": "Q1", "answer_given": "1"},
        )
        r_missing = client.post(
            f"/api/quiz/sessions/{uuid4()}/check",
            headers={"Authorization": "Bearer learner"},
            json={"client_id": str(uuid4()), "qid": "Q1", "answer_given": "1"},
        )
    for r in (r_foreign, r_missing):
        assert r.status_code == 404
        for key in ("answer", "accept", "explain", "why_wrong"):
            assert key not in r.text


def test_check_course_refusal_runs_before_replay_readback(monkeypatch):
    cid = str(uuid4())
    # Even with an already-stored attempt for the same user+session+client_id,
    # Course sessions MUST return 409 with no key and NEVER read quiz_attempts.
    db = _FakeDB(
        session=_session(),
        bank=_bank(skill_area="course"),
        questions=[_mcq_question()],
        attempts=[{"client_id": cid, "user_id": USER, "session_id": SESS, "qid": "Q1", "answer_given": "1", "is_correct": True}],
    )
    client = _client(monkeypatch)
    with patch.object(quiz_service, "supabase_admin", db):
        resp = client.post(
            f"/api/quiz/sessions/{SESS}/check",
            headers={"Authorization": "Bearer learner"},
            json={"client_id": cid, "qid": "Q1", "answer_given": "1"},
        )
    assert resp.status_code == 409
    assert resp.json()["detail"]["code"] == "check_not_for_course"
    assert not any(table == "quiz_attempts" for table, _ in db.reads)
    for key in ("answer", "accept", "explain", "why_wrong"):
        assert key not in resp.text


def test_check_course_assignment_and_advanced_vocab_refused(monkeypatch):
    db_assign = _FakeDB(
        session=_session(class_assignment_item_id="item-9"),
        bank=_bank(skill_area="grammar"),
        items=[{"id": "item-9", "assignment_id": "a-9"}],
        assignments=[{"id": "a-9", "skill": "course"}],
        questions=[_mcq_question()],
    )
    db_adv = _FakeDB(
        session=_session(),
        bank=_bank(skill_area="vocab", meta={"runtime": {"kind": "advanced_vocab"}}),
        questions=[_mcq_question()],
    )
    client = _client(monkeypatch)
    with patch.object(quiz_service, "supabase_admin", db_assign):
        r1 = client.post(
            f"/api/quiz/sessions/{SESS}/check",
            headers={"Authorization": "Bearer learner"},
            json={"client_id": str(uuid4()), "qid": "Q1", "answer_given": "1"},
        )
    with patch.object(quiz_service, "supabase_admin", db_adv):
        r2 = client.post(
            f"/api/quiz/sessions/{SESS}/check",
            headers={"Authorization": "Bearer learner"},
            json={"client_id": str(uuid4()), "qid": "Q1", "answer_given": "1"},
        )
    assert r1.status_code == 409
    assert r1.json()["detail"]["code"] == "check_not_for_course"
    assert r2.status_code == 409


def test_check_replay_returns_stored_verdict_even_after_session_ended(monkeypatch):
    cid = str(uuid4())
    db = _FakeDB(
        session=_session(ended_at="2026-12-24T00:00:00Z", ended_by="completed"),
        bank=_bank(),
        questions=[_mcq_question()],
        attempts=[{"client_id": cid, "user_id": USER, "session_id": SESS, "qid": "Q1", "answer_given": "0", "is_correct": False}],
    )
    client = _client(monkeypatch)
    with patch.object(quiz_service, "supabase_admin", db):
        r_replay = client.post(
            f"/api/quiz/sessions/{SESS}/check",
            headers={"Authorization": "Bearer learner"},
            # Sends a DIFFERENT answer_given; stored "0" must win.
            json={"client_id": cid, "qid": "Q1", "answer_given": "1"},
        )
        r_new = client.post(
            f"/api/quiz/sessions/{SESS}/check",
            headers={"Authorization": "Bearer learner"},
            json={"client_id": str(uuid4()), "qid": "Q1", "answer_given": "1"},
        )
    assert r_replay.status_code == 200
    assert r_replay.json()["replayed"] is True
    assert r_replay.json()["is_correct"] is False
    assert r_replay.json()["why_wrong"] == "trap A"
    assert db.writes == []
    assert r_new.status_code == 409
    assert r_new.json()["detail"]["code"] == "session_ended"


def test_check_client_id_conflict_and_foreign_qid(monkeypatch):
    cid = str(uuid4())
    db = _FakeDB(
        session=_session(),
        bank=_bank(),
        questions=[_mcq_question()],
        attempts=[{"client_id": cid, "user_id": OTHER, "session_id": OTHER_SESS, "qid": "Q1", "answer_given": "1", "is_correct": True}],
    )
    client = _client(monkeypatch)
    with patch.object(quiz_service, "supabase_admin", db):
        r_conflict = client.post(
            f"/api/quiz/sessions/{SESS}/check",
            headers={"Authorization": "Bearer learner"},
            json={"client_id": cid, "qid": "Q1", "answer_given": "1"},
        )
        r_qid = client.post(
            f"/api/quiz/sessions/{SESS}/check",
            headers={"Authorization": "Bearer learner"},
            json={"client_id": str(uuid4()), "qid": "FOREIGN", "answer_given": "1"},
        )
    assert r_conflict.status_code == 409
    assert r_conflict.json()["detail"]["code"] == "client_id_conflict"
    assert r_qid.status_code == 422
    assert db.writes == []


def test_check_review_mode_requires_prior_attempt_and_never_writes(monkeypatch):
    db = _FakeDB(
        session=_session(),
        bank=_bank(),
        questions=[_mcq_question(qid="Q1"), _mcq_question(qid="Q2")],
        attempts=[{"client_id": str(uuid4()), "user_id": USER, "bank_id": BANK, "session_id": OTHER_SESS, "qid": "Q1", "answer_given": "1", "is_correct": True}],
    )
    kp_calls = []
    client = _client(monkeypatch)
    with (
        patch.object(quiz_service, "supabase_admin", db),
        patch.object(quiz_service, "_record_quiz_kp_evidence", side_effect=lambda *a: kp_calls.append(a)),
    ):
        r_unanswered = client.post(
            f"/api/quiz/sessions/{SESS}/check",
            headers={"Authorization": "Bearer learner"},
            json={"client_id": str(uuid4()), "qid": "Q2", "answer_given": "1", "review": True},
        )
        r_answered = client.post(
            f"/api/quiz/sessions/{SESS}/check",
            headers={"Authorization": "Bearer learner"},
            json={"client_id": str(uuid4()), "qid": "Q1", "answer_given": "1", "review": True},
        )
    assert r_unanswered.status_code == 409
    assert r_unanswered.json()["detail"]["code"] == "review_needs_attempt"
    assert r_answered.status_code == 200
    assert r_answered.json()["is_correct"] is True
    assert r_answered.json()["replayed"] is False
    assert db.writes == []
    assert kp_calls == []


def test_check_managed_grammar_uses_rpc_and_forces_review_session(monkeypatch):
    db = _FakeDB(
        session=_session(grammar_admission_kind="review"),
        bank=_bank(grammar_canonical_code="GRAMMAR-TEST"),
        questions=[_mcq_question()],
    )
    rpc_calls = []

    def fake_progress(_client, **kwargs):
        rpc_calls.append(kwargs)
        return {"ok": True}, kwargs["attempts"]

    client = _client(monkeypatch)
    with (
        patch.object(quiz_service, "supabase_admin", db),
        patch.object(grammar_quiz_session, "is_managed", return_value=True),
        patch.object(grammar_quiz_session, "progress", side_effect=fake_progress),
        patch.object(quiz_service, "_record_quiz_kp_evidence"),
    ):
        # Managed review session forces review=True even when body passes review=False.
        r_review = client.post(
            f"/api/quiz/sessions/{SESS}/check",
            headers={"Authorization": "Bearer learner"},
            json={"client_id": str(uuid4()), "qid": "Q1", "answer_given": "1", "review": False},
        )
    assert r_review.status_code == 409
    assert r_review.json()["detail"]["code"] == "review_needs_attempt"
    assert rpc_calls == []

    db.tables["quiz_sessions"][0]["grammar_admission_kind"] = "run"
    with (
        patch.object(quiz_service, "supabase_admin", db),
        patch.object(grammar_quiz_session, "is_managed", return_value=True),
        patch.object(grammar_quiz_session, "progress", side_effect=fake_progress),
        patch.object(quiz_service, "_record_quiz_kp_evidence"),
    ):
        r_run = client.post(
            f"/api/quiz/sessions/{SESS}/check",
            headers={"Authorization": "Bearer learner"},
            json={"client_id": str(uuid4()), "qid": "Q1", "answer_given": "1"},
        )
    assert r_run.status_code == 200
    assert len(rpc_calls) == 1
    assert rpc_calls[0]["stats"] == []


def test_check_managed_ended_and_reset_refuses_review_before_qid_and_delegates_run(monkeypatch, caplog):
    db = _FakeDB(
        session=_session(
            grammar_admission_kind="review",
            ended_at="2026-12-24T00:00:00Z",
            ended_by="completed",
            grammar_reset_at="2026-12-24T01:00:00Z",
        ),
        bank=_bank(grammar_canonical_code="GRAMMAR-TEST"),
        questions=[_mcq_question()],
    )
    rpc_calls = []

    def fake_progress(_client, **kwargs):
        rpc_calls.append(kwargs)
        return {"ok": True}, kwargs["attempts"]

    client = _client(monkeypatch)
    with (
        caplog.at_level("WARNING"),
        patch.object(quiz_service, "supabase_admin", db),
        patch.object(grammar_quiz_session, "is_managed", return_value=True),
        patch.object(grammar_quiz_session, "progress", side_effect=fake_progress),
        patch.object(quiz_service, "_record_quiz_kp_evidence"),
    ):
        # Review session (reset + ended) refuses with 409 BEFORE qid lookup (even FOREIGN qid).
        r_adm_review = client.post(
            f"/api/quiz/sessions/{SESS}/check",
            headers={"Authorization": "Bearer learner"},
            json={"client_id": str(uuid4()), "qid": "FOREIGN", "answer_given": "1", "review": False},
        )
        # Explicit review=True on non-review managed ended session refuses with session_ended.
        db.tables["quiz_sessions"][0]["grammar_admission_kind"] = "run"
        db.tables["quiz_sessions"][0]["grammar_reset_at"] = None
        r_body_review = client.post(
            f"/api/quiz/sessions/{SESS}/check",
            headers={"Authorization": "Bearer learner"},
            json={"client_id": str(uuid4()), "qid": "FOREIGN", "answer_given": "1", "review": True},
        )
        # Non-review managed reset + ended delegates precedence to RPC.
        db.tables["quiz_sessions"][0]["grammar_reset_at"] = "2026-12-24T01:00:00Z"
        r_run = client.post(
            f"/api/quiz/sessions/{SESS}/check",
            headers={"Authorization": "Bearer learner"},
            json={"client_id": str(uuid4()), "qid": "Q1", "answer_given": "1", "review": False},
        )

    assert r_adm_review.status_code == 409
    assert r_adm_review.json()["detail"]["code"] == "grammar_reset_stale"
    assert r_body_review.status_code == 409
    assert r_body_review.json()["detail"]["code"] == "session_ended"
    assert r_run.status_code == 200
    assert len(rpc_calls) == 1
    assert f"[quiz] check failed session={SESS} code=grammar_reset_stale" in caplog.text
    assert f"[quiz] check failed session={SESS} code=session_ended" in caplog.text


def test_check_concurrent_empty_upsert_readback_and_conflict(monkeypatch, caplog):
    cid = str(uuid4())
    db = _FakeDB(session=_session(), bank=_bank(), questions=[_mcq_question()])
    db.simulate_empty_upsert = True
    client = _client(monkeypatch)

    with (
        caplog.at_level("WARNING"),
        patch.object(quiz_service, "supabase_admin", db),
        patch.object(quiz_service, "_record_quiz_kp_evidence"),
    ):
        # Empty upsert with NO matching attempt under this user+session -> 409 client_id_conflict.
        r_conflict = client.post(
            f"/api/quiz/sessions/{SESS}/check",
            headers={"Authorization": "Bearer learner"},
            json={"client_id": cid, "qid": "Q1", "answer_given": "1"},
        )
        # Empty upsert AFTER another request persisted the row for this user+session -> read-back replay.
        orig_execute = _FakeQuery.execute

        def race_execute(self):
            res = orig_execute(self)
            if self.op == "upsert":
                self.db.tables["quiz_attempts"].append({
                    "client_id": cid,
                    "user_id": USER,
                    "session_id": SESS,
                    "qid": "Q1",
                    "answer_given": "0",
                    "is_correct": False,
                })
            return res

        with patch.object(_FakeQuery, "execute", race_execute):
            r_replay = client.post(
                f"/api/quiz/sessions/{SESS}/check",
                headers={"Authorization": "Bearer learner"},
                json={"client_id": cid, "qid": "Q1", "answer_given": "1"},
            )

    assert r_conflict.status_code == 409
    assert r_conflict.json()["detail"]["code"] == "client_id_conflict"
    assert f"[quiz] check failed session={SESS} code=client_id_conflict" in caplog.text
    assert r_replay.status_code == 200
    assert r_replay.json()["replayed"] is True
    assert r_replay.json()["is_correct"] is False
    assert r_replay.json()["why_wrong"] == "trap A"


def test_check_managed_rpc_refusals_propagated_and_logged(monkeypatch, caplog):
    cases = [
        ("grammar_reset_stale", "Tiến độ của lượt này đã được làm lại."),
        ("grammar_revision_mismatch", "Phiên bản Grammar không khớp."),
        ("grammar_text_match_policy_required", "Cần xác nhận cách chấm Grammar."),
    ]
    client = _client(monkeypatch)
    for error_code, message in cases:
        caplog.clear()
        db = _FakeDB(
            session=_session(grammar_admission_kind="run"),
            bank=_bank(grammar_canonical_code="GRAMMAR-TEST"),
            questions=[_mcq_question()],
        )
        with (
            caplog.at_level("WARNING"),
            patch.object(quiz_service, "supabase_admin", db),
            patch.object(grammar_quiz_session, "is_managed", return_value=True),
            patch.object(
                grammar_quiz_session,
                "progress",
                side_effect=HTTPException(409, {"error_code": error_code, "message": message}),
            ),
            patch.object(quiz_service, "_record_quiz_kp_evidence"),
        ):
            resp = client.post(
                f"/api/quiz/sessions/{SESS}/check",
                headers={"Authorization": "Bearer learner"},
                json={"client_id": str(uuid4()), "qid": "Q1", "answer_given": "1"},
            )
        assert resp.status_code == 409
        assert resp.json()["detail"]["error_code"] == error_code
        assert f"[quiz] check failed session={SESS} code={error_code}" in caplog.text


def test_replay_keeps_the_stored_verdict_when_the_key_changed_since(monkeypatch):
    cid = str(uuid4())
    db = _FakeDB(
        session=_session(),
        bank=_bank(),
        questions=[_mcq_question(answer=2)],
        attempts=[{"client_id": cid, "user_id": USER, "session_id": SESS, "qid": "Q1",
                   "answer_given": "1", "is_correct": True}],
    )
    client = _client(monkeypatch)
    with patch.object(quiz_service, "supabase_admin", db):
        resp = client.post(
            f"/api/quiz/sessions/{SESS}/check",
            headers={"Authorization": "Bearer learner"},
            json={"client_id": cid, "qid": "Q1", "answer_given": "1"},
        )
    assert resp.status_code == 200
    assert resp.json()["is_correct"] is True
    assert resp.json()["replayed"] is True


def test_check_refuses_when_the_assignment_scope_cannot_be_proved(monkeypatch):
    db = _FakeDB(
        session=_session(class_assignment_item_id="gone"), bank=_bank(), questions=[_mcq_question()],
    )
    client = _client(monkeypatch)
    with patch.object(quiz_service, "supabase_admin", db):
        resp = client.post(
            f"/api/quiz/sessions/{SESS}/check",
            headers={"Authorization": "Bearer learner"},
            json={"client_id": str(uuid4()), "qid": "Q1", "answer_given": "1"},
        )
    assert resp.status_code == 404
    assert "explain" not in resp.text
    assert db.writes == []
