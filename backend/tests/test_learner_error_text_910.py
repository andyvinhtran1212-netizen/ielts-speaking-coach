"""Mục 910 đợt 2 (D-1196) — LEARNER-ERR-LANG-1 verification tests.

Verifies every updated learner-visible error message returns the exact HTTP
status code and exact Vietnamese message through real route/service calls,
verifies ``Cache-Control: private, no-store`` on all three listening block
responses whose detail no longer contains the old English marker, verifies
an unpublished programme item returns the Vietnamese 404, and sweeps all
checked messages for leftover English copy.
"""

from __future__ import annotations

import asyncio
import uuid
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from models.listening_blackeye import PROGRAMME as _BE_PROGRAMME
from routers import exercises, flashcards
from routers.listening import attempts as l_attempts
from routers.listening import dictation as l_dictation
from routers.listening import student_fulltest as l_ft
from services import mock_correction_service, mock_paper_policy, rate_limit

_BLACK_EYE_ROW = {
    "id": "00000000-0000-4000-8000-00000000be01",
    "test_id": "BE-1",
    "status": "published",
    "is_public": True,
    "exam_only": False,
    "public_practice_enabled": True,
    "programme_id": _BE_PROGRAMME,
    "metadata": {"source_collection": _BE_PROGRAMME},
}

_FORBIDDEN_ENGLISH = (
    "not enabled for your account",
    "already bound to different input",
    "Session not found",
    "Session is no longer active",
    "Session cannot be completed",
    "Exercise not found",
    "Every exercise must be persisted",
    "Stack not found",
    "Vocabulary entry not found",
    "flashcard reviews reached",
    "Test bundle not found",
    "Paper not found or unavailable",
    "Black Eye dictation requires",
    "Black Eye binding required",
    "Black Eye activity unavailable",
    "Attempt not found",
    "Attempt does not match",
    "Attempt unavailable for this delivery purpose",
    "Web explanation",
)


class _Q:
    def __init__(self, rows):
        self._rows = list(rows)

    def select(self, *_a, **_k):
        return self

    def eq(self, col, val):
        self._rows = [r for r in self._rows if r.get(col) == val]
        return self

    def in_(self, col, vals):
        s = set(vals)
        self._rows = [r for r in self._rows if r.get(col) in s]
        return self

    def order(self, *_a, **_k):
        return self

    def limit(self, n):
        self._rows = self._rows[:n]
        return self

    def execute(self):
        return SimpleNamespace(data=self._rows, count=len(self._rows))


class _DB:
    def __init__(self, tables: dict[str, list[dict]], rpc_result=None):
        self._tables = tables
        self._rpc_result = rpc_result

    def table(self, name: str):
        return _Q(self._tables.get(name, []))

    def rpc(self, _name: str, _params: dict):
        return SimpleNamespace(execute=lambda: SimpleNamespace(data=self._rpc_result))


def _collect_text(detail) -> str:
    if isinstance(detail, dict):
        return str(detail.get("message") or "")
    return str(detail or "")


def _assert_no_english(msg: str) -> None:
    lower = msg.lower()
    for bad in _FORBIDDEN_ENGLISH:
        assert bad.lower() not in lower, f"leftover English fragment {bad!r} in {msg!r}"


def test_exercises_error_messages(monkeypatch):
    seen: list[str] = []

    async def _user(_auth):
        return {"id": "u-1"}

    monkeypatch.setattr(exercises, "get_supabase_user", _user)
    monkeypatch.setattr(exercises, "_bearer_token", lambda _a: "tok")

    # 1. D1 disabled (403)
    monkeypatch.setattr(exercises, "is_d1_enabled", lambda *_a: False)
    with pytest.raises(HTTPException) as exc:
        exercises._require_d1_enabled("u-1")
    assert exc.value.status_code == 403
    assert exc.value.detail == "Tài khoản của bạn chưa mở phần bài điền từ."
    seen.append(exc.value.detail)

    monkeypatch.setattr(exercises, "is_d1_enabled", lambda *_a: True)

    # 2. client_attempt_id conflict (409)
    conflict_cid = uuid.uuid4()
    db_conflict = _DB({
        "d1_sessions": [{
            "id": "s-1",
            "status": "active",
            "exercise_ids": ["ex-1"],
            "exercise_snapshot": [{"id": "ex-1", "answer": "old", "source": "admin", "content": {}}],
        }],
        "vocabulary_exercise_attempts": [{
            "id": "att-1",
            "user_id": "u-1",
            "exercise_id": "ex-1",
            "session_id": "s-1",
            "client_attempt_id": str(conflict_cid),
            "user_answer": "old",
            "is_correct": False,
        }],
    })
    monkeypatch.setattr(exercises.rate_limit, "enforce_exercise_rate_limit", lambda **_k: None)
    monkeypatch.setattr(exercises, "_service_sb", lambda: db_conflict)
    monkeypatch.setattr(exercises, "_user_sb", lambda _t: db_conflict)
    with pytest.raises(HTTPException) as exc:
        asyncio.run(exercises.submit_d1_attempt(
            "ex-1",
            exercises.D1AttemptRequest(
                user_answer="new",
                session_id="s-1",
                client_attempt_id=conflict_cid,
            ),
            authorization="Bearer tok",
        ))
    assert exc.value.status_code == 409
    assert exc.value.detail == "Câu này đã được lưu với đáp án khác. Tải lại trang để làm tiếp."
    seen.append(exc.value.detail)

    # 3. Submit attempt: session not found (404)
    db_no_sess = _DB({"d1_sessions": []})
    monkeypatch.setattr(exercises, "_user_sb", lambda _t: db_no_sess)
    monkeypatch.setattr(exercises, "_service_sb", lambda: db_no_sess)
    with pytest.raises(HTTPException) as exc:
        asyncio.run(exercises.submit_d1_attempt(
            "ex-1",
            exercises.D1AttemptRequest(user_answer="abc", session_id="s-1"),
            authorization="Bearer tok",
        ))
    assert exc.value.status_code == 404
    assert exc.value.detail == "Không tìm thấy lượt làm này. Tải lại trang để bắt đầu lượt mới."
    seen.append(exc.value.detail)

    # 4. Submit attempt: session inactive (409)
    db_inactive = _DB({"d1_sessions": [{"id": "s-1", "status": "completed", "exercise_ids": ["ex-1"], "exercise_snapshot": []}]})
    monkeypatch.setattr(exercises, "_user_sb", lambda _t: db_inactive)
    with pytest.raises(HTTPException) as exc:
        asyncio.run(exercises.submit_d1_attempt(
            "ex-1",
            exercises.D1AttemptRequest(user_answer="abc", session_id="s-1"),
            authorization="Bearer tok",
        ))
    assert exc.value.status_code == 409
    assert exc.value.detail == "Lượt làm này đã kết thúc. Tải lại trang để tiếp tục."
    seen.append(exc.value.detail)

    # 5. Submit attempt: exercise not found (404)
    db_no_ex = _DB({"vocabulary_exercises": []})
    monkeypatch.setattr(exercises, "_user_sb", lambda _t: db_no_ex)
    monkeypatch.setattr(exercises, "_service_sb", lambda: db_no_ex)
    monkeypatch.setattr(exercises.rate_limit, "enforce_exercise_rate_limit", lambda **_k: None)
    with pytest.raises(HTTPException) as exc:
        asyncio.run(exercises.submit_d1_attempt(
            "ex-missing",
            exercises.D1AttemptRequest(user_answer="abc"),
            authorization="Bearer tok",
        ))
    assert exc.value.status_code == 404
    assert exc.value.detail == "Câu này không còn trong kho bài."
    seen.append(exc.value.detail)

    # 6. Get session not found (404)
    monkeypatch.setattr(exercises, "_user_sb", lambda _t: _DB({"d1_sessions": []}))
    with pytest.raises(HTTPException) as exc:
        asyncio.run(exercises.get_d1_session("s-missing", authorization="Bearer tok"))
    assert exc.value.status_code == 404
    assert exc.value.detail == "Không tìm thấy lượt làm này. Tải lại trang để bắt đầu lượt mới."
    seen.append(exc.value.detail)

    # 7. Complete session not found (404)
    with pytest.raises(HTTPException) as exc:
        asyncio.run(exercises.complete_d1_session("s-missing", authorization="Bearer tok"))
    assert exc.value.status_code == 404
    assert exc.value.detail == "Không tìm thấy lượt làm này. Tải lại trang để bắt đầu lượt mới."
    seen.append(exc.value.detail)

    # 8. Complete session missing persisted attempts (409 dict with message)
    db_inc = _DB({
        "d1_sessions": [{"id": "s-1", "exercise_ids": ["ex-1"], "exercise_snapshot": [], "total_count": 1, "status": "active"}],
        "vocabulary_exercise_attempts": [],
    })
    monkeypatch.setattr(exercises, "_user_sb", lambda _t: db_inc)
    with pytest.raises(HTTPException) as exc:
        asyncio.run(exercises.complete_d1_session("s-1", authorization="Bearer tok"))
    assert exc.value.status_code == 409
    assert exc.value.detail["error"] == "session_incomplete"
    assert exc.value.detail["message"] == "Còn câu chưa được lưu. Tải lại trang để làm nốt."
    seen.append(exc.value.detail["message"])

    # 9. Complete session from invalid state (409)
    db_bad_state = _DB({
        "d1_sessions": [{"id": "s-1", "exercise_ids": ["ex-1"], "exercise_snapshot": [{"id": "ex-1", "content": {}}], "total_count": 1, "status": "abandoned"}],
        "vocabulary_exercise_attempts": [{"id": "a-1", "session_id": "s-1", "exercise_id": "ex-1", "user_answer": "x", "is_correct": True, "attempted_at": "2026-12-01T00:00:00Z"}],
    })
    monkeypatch.setattr(exercises, "_user_sb", lambda _t: db_bad_state)
    with pytest.raises(HTTPException) as exc:
        asyncio.run(exercises.complete_d1_session("s-1", authorization="Bearer tok"))
    assert exc.value.status_code == 409
    assert exc.value.detail == "Lượt làm này đã kết thúc. Tải lại trang để tiếp tục."
    seen.append(exc.value.detail)

    for m in seen:
        _assert_no_english(m)


def test_flashcards_and_rate_limit_messages(monkeypatch):
    seen: list[str] = []

    async def _user(_auth):
        return {"id": "u-1"}

    monkeypatch.setattr(flashcards, "get_supabase_user", _user)
    monkeypatch.setattr(flashcards, "_require_flashcards_enabled", lambda _u: None)
    monkeypatch.setattr(flashcards, "_bearer_token", lambda _a: "tok")

    # Stack not found (auto + manual)
    monkeypatch.setattr(flashcards, "_user_sb", lambda _t: _DB({"flashcard_stacks": []}))
    for sid in ("auto:nope", "11111111-1111-4111-8111-111111111111"):
        with pytest.raises(HTTPException) as exc:
            asyncio.run(flashcards.list_cards_in_stack(sid, authorization="Bearer tok"))
        assert exc.value.status_code == 404
        assert exc.value.detail == "Bộ thẻ này không tồn tại."
        seen.append(exc.value.detail)

    # Vocab entry not found (404)
    monkeypatch.setattr(flashcards, "_user_sb", lambda _t: _DB({"user_vocabulary": []}))
    monkeypatch.setattr(flashcards, "enforce_flashcard_rate_limit", lambda **_k: None)
    with pytest.raises(HTTPException) as exc:
        asyncio.run(flashcards.submit_review("v-1", flashcards.ReviewRequest(rating="good"), authorization="Bearer tok"))
    assert exc.value.status_code == 404
    assert exc.value.detail == "Từ này không còn trong sổ từ của bạn."
    seen.append(exc.value.detail)

    # Review idempotency conflict (409)
    monkeypatch.setattr(flashcards, "_load_review_receipt", lambda *_a: {"vocabulary_id": "v-1", "rating": "hard"})
    with pytest.raises(HTTPException) as exc:
        asyncio.run(flashcards.submit_review(
            "v-1",
            flashcards.ReviewRequest(rating="easy", client_review_id=uuid.uuid4()),
            authorization="Bearer tok",
        ))
    assert exc.value.status_code == 409
    assert exc.value.detail == "Thẻ này đã được lưu với mức đánh giá khác. Tải lại trang để ôn tiếp."
    seen.append(exc.value.detail)

    # Daily limit (429)
    monkeypatch.setattr(rate_limit, "count_flashcard_reviews_today", lambda _uid: 500)
    with pytest.raises(HTTPException) as exc:
        rate_limit.enforce_flashcard_rate_limit(user_id="u-1", daily_limit=500)
    assert exc.value.status_code == 429
    assert exc.value.detail["error"] == "rate_limit_exceeded"
    assert exc.value.detail["message"] == "Bạn đã dùng hết lượt ôn hôm nay. Lượt mới có từ 0 giờ."
    seen.append(exc.value.detail["message"])

    for m in seen:
        _assert_no_english(m)


def test_listening_messages_and_no_store_headers(monkeypatch):
    app = FastAPI()
    app.include_router(l_attempts.user_router)
    app.include_router(l_dictation.user_router)
    app.include_router(l_ft.user_router)
    client = TestClient(app)

    async def _auth(_authz=None):
        return {"id": "u-1", "email": "syn@example.test"}

    monkeypatch.setattr(l_attempts, "_require_auth", _auth)
    monkeypatch.setattr(l_dictation, "_require_auth", _auth)
    monkeypatch.setattr(l_ft, "_require_auth", _auth)

    tid = _BLACK_EYE_ROW["id"]

    # 1. Unpublished Black Eye test opened from programme/player -> Vietnamese 404
    db_unpub = _DB({"listening_tests": [{**_BLACK_EYE_ROW, "status": "draft"}]})
    for mod in (l_attempts, l_dictation, l_ft):
        monkeypatch.setattr(mod, "supabase_admin", db_unpub)

    r_start_404 = client.post(f"/api/listening/tests/{tid}/attempts", json={}, headers={"Authorization": "Bearer tok"})
    assert r_start_404.status_code == 404
    assert r_start_404.json()["detail"] == "Bài này hiện không mở."
    _assert_no_english(r_start_404.json()["detail"])

    r_dict_404 = client.get(f"/api/listening/tests/{tid}/dictation", headers={"Authorization": "Bearer tok"})
    assert r_dict_404.status_code == 404
    assert r_dict_404.json()["detail"] == "Bài này hiện không mở."

    r_player_404 = client.get(f"/api/listening/tests/{tid}", headers={"Authorization": "Bearer tok"})
    assert r_player_404.status_code == 404
    assert r_player_404.json()["detail"] == "Bài này hiện không mở."

    # 2. Published Black Eye test: all 3 blocked paths return Vietnamese 422 + Cache-Control: private, no-store
    db_pub = _DB({"listening_tests": [_BLACK_EYE_ROW]})
    for mod in (l_attempts, l_dictation, l_ft):
        monkeypatch.setattr(mod, "supabase_admin", db_pub)

    r_attempt_422 = client.post(f"/api/listening/tests/{tid}/attempts", json={}, headers={"Authorization": "Bearer tok"})
    assert r_attempt_422.status_code == 422
    assert r_attempt_422.json()["detail"] == "Bài nghe này không mở ở trang này."
    assert r_attempt_422.headers.get("cache-control") == "private, no-store"
    _assert_no_english(r_attempt_422.json()["detail"])

    r_dict_422 = client.get(f"/api/listening/tests/{tid}/dictation", headers={"Authorization": "Bearer tok"})
    assert r_dict_422.status_code == 422
    assert r_dict_422.json()["detail"] == "Bài nghe này chưa có phần chép chính tả."
    assert r_dict_422.headers.get("cache-control") == "private, no-store"
    _assert_no_english(r_dict_422.json()["detail"])

    with pytest.raises(HTTPException) as exc:
        l_dictation._published_test_for_dictation(tid, "u-1")
    assert exc.value.status_code == 422
    assert exc.value.detail == "Bài nghe này chưa có phần chép chính tả."
    assert (exc.value.headers or {}).get("Cache-Control") == "private, no-store"
    _assert_no_english(exc.value.detail)


def test_mock_paper_policy_and_correction_event_messages(monkeypatch):
    # 1. admission_required keeps reason + adds Vietnamese message
    db_adm = _DB({}, rpc_result={"allowed": False, "reason": "admission_required"})
    with pytest.raises(HTTPException) as exc:
        mock_paper_policy.authorize(db_adm, "listening", "p-1", "u-1", purpose="delivery")
    assert exc.value.status_code == 409
    assert exc.value.detail["reason"] == "admission_required"
    assert exc.value.detail["next_actions"] == ["admit_attempt"]
    assert exc.value.detail["message"] == "Chưa mở được bài này. Hãy mở lại từ trang bài giao hoặc trang Thi thử; vẫn lỗi thì nhắn giáo viên."
    _assert_no_english(exc.value.detail["message"])

    # 2. paper not allowed -> 404
    db_deny = _DB({}, rpc_result={"allowed": False, "reason": "not_published"})
    with pytest.raises(HTTPException) as exc:
        mock_paper_policy.authorize(db_deny, "reading", "p-1", "u-1", purpose="delivery")
    assert exc.value.status_code == 404
    assert exc.value.detail == "Bài này hiện không mở."
    _assert_no_english(exc.value.detail)

    # 3. owned_delivery_snapshot: not found / sitting mismatch / purpose mismatch
    with pytest.raises(HTTPException) as exc:
        mock_paper_policy.owned_delivery_snapshot(
            _DB({"reading_test_attempts": []}),
            "reading", "p-1", "u-1",
            {"attempt_purpose": "practice", "attempt_id": "a-1"},
        )
    assert exc.value.status_code == 404
    assert exc.value.detail == "Không tìm thấy lượt làm này. Tải lại trang để thử lại."
    _assert_no_english(exc.value.detail)

    with pytest.raises(HTTPException) as exc:
        mock_paper_policy.owned_delivery_snapshot(
            _DB({"reading_test_attempts": [{"id": "a-1", "user_id": "u-1", "test_id": "p-1", "sitting_id": "s-other"}]}),
            "reading", "p-1", "u-1",
            {"attempt_purpose": "mock_delivery", "mock_sitting_id": "s-1", "attempt_id": "a-1"},
        )
    assert exc.value.status_code == 409
    assert exc.value.detail == "Lượt làm này không mở được ở đây. Hãy mở lại từ trang Thi thử."
    _assert_no_english(exc.value.detail)

    with pytest.raises(HTTPException) as exc:
        mock_paper_policy.owned_delivery_snapshot(
            _DB({"reading_test_attempts": [{"id": "a-1", "user_id": "u-1", "test_id": "p-1", "sitting_id": "s-1"}]}),
            "reading", "p-1", "u-1",
            {"attempt_purpose": "practice", "attempt_id": "a-1"},
        )
    assert exc.value.status_code == 404
    assert exc.value.detail == "Lượt làm này không mở được ở đây. Hãy mở lại từ trang Thi thử."
    _assert_no_english(exc.value.detail)

    # 4. record_correction_event messages
    monkeypatch.setattr(mock_correction_service, "fetch_owned_submitted_attempt", lambda *_a: {"id": "a-1"})
    monkeypatch.setattr(mock_correction_service, "explanation_access", lambda *_a: {"allowed": False, "items": {}})
    with pytest.raises(mock_correction_service.PolicyError) as exc:
        mock_correction_service.record_correction_event(
            "reading", "a-1", "u-1", 1, event_id="ev-1", event_name="opened", payload={}
        )
    assert str(exc.value) == "Lời giải của bài này đang tạm đóng."
    _assert_no_english(str(exc.value))

    monkeypatch.setattr(mock_correction_service, "explanation_access", lambda *_a: {"allowed": True, "items": {}})
    with pytest.raises(mock_correction_service.NotFoundError) as exc:
        mock_correction_service.record_correction_event(
            "reading", "a-1", "u-1", 1, event_id="ev-2", event_name="opened", payload={}
        )
    assert str(exc.value) == "Câu này chưa có lời giải."
    _assert_no_english(str(exc.value))
