"""Tests for AI-FAIL-TRUTH-1 Phần B (Mục 982 · D-1262) via real main.http_exception_handler."""
from __future__ import annotations

import copy
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
from starlette.exceptions import HTTPException as StarletteHTTPException

import main
from services import course_pronunciation as cp_svc
from services import exam_content_service as ec_svc
from services import mock_exam_service as me_svc
from services.errors import GENERIC_MESSAGE, safe_detail


def _make_app_with_real_handler(monkeypatch):
    logged = []
    # Capture 5xx error logs emitted by main.http_exception_handler without touching DB.
    monkeypatch.setattr(main, "_insert_error_log_safely", lambda payload: logged.append(payload))

    app = FastAPI()
    app.add_exception_handler(StarletteHTTPException, main.http_exception_handler)

    @app.get("/coded")
    async def coded():
        raise HTTPException(503, {"code": "goal_write_failed", "message": "Máy chủ chưa xác nhận được việc lưu.", "ref": "caller-ref"})

    @app.get("/listening/coded")
    async def listening_coded():
        raise HTTPException(503, {"code": "some_code", "message": "Không được lộ ở /listening"})

    @app.get("/raw-secret")
    async def raw_secret():
        raise HTTPException(500, "DB_SECRET_LEAK password=123")

    @app.get("/only-error")
    async def only_error():
        raise HTTPException(503, {"error": "something"})

    @app.get("/validation-nested")
    async def validation_nested():
        raise HTTPException(503, {
            "code": "safe_code",
            "message": "Câu vô hại.",
            "extra": "input_value='TOP_SECRET_TOKEN'",
        })

    @app.get("/trailing-newline")
    async def trailing_newline():
        raise HTTPException(503, {"code": "bad_code\n", "message": "Không hợp lệ."})

    return TestClient(app, raise_server_exceptions=False), logged


def test_safe_detail_rules_and_non_mutation():
    original = {"code": "settings_write_failed", "message": "Máy chủ chưa xác nhận được việc lưu.", "ref": "old"}
    snapshot = copy.deepcopy(original)
    out = safe_detail(503, original, ref="req-1234")
    assert original == snapshot  # must not mutate caller dict
    assert out == {
        "code": "settings_write_failed",
        "message": "Máy chủ chưa xác nhận được việc lưu.",
        "error_code": "settings_write_failed",
        "ref": "req-1234",
    }

    for bad in (
        "raw secret",
        {"error": "only error"},
        {"code": "missing_msg"},
        {"code": "blank_msg", "message": "   "},
        {"code": "BadCase", "message": "ok"},
        {"code": "trailing_nl\n", "message": "ok"},
        {"code": "ok_code", "message": "ok", "nested": "errors.pydantic.dev/foo"},
        {"code": "ok_code", "message": "ok", "nested": {"input": "secret"}},
    ):
        sanitized = safe_detail(503, bad, ref="req-9999")
        assert sanitized == {"error_code": "internal_error", "message": GENERIC_MESSAGE, "ref": "req-9999"}


def test_real_handler_forwards_coded_5xx_and_blocks_listening_and_secrets(monkeypatch):
    client, logged = _make_app_with_real_handler(monkeypatch)

    r_coded = client.get("/coded")
    assert r_coded.status_code == 503
    body = r_coded.json()["detail"]
    assert body["error_code"] == "goal_write_failed"
    assert body["code"] == "goal_write_failed"
    assert body["message"] == "Máy chủ chưa xác nhận được việc lưu."
    assert body["ref"] != "caller-ref"  # overwritten by request id
    assert any(p.get("extra", {}).get("error_code") == "goal_write_failed" for p in logged)

    r_lis = client.get("/listening/coded")
    assert r_lis.status_code == 503
    assert r_lis.json()["detail"]["error_code"] == "internal_error"
    assert r_lis.json()["detail"]["message"] == GENERIC_MESSAGE

    for path in ("/raw-secret", "/only-error", "/validation-nested", "/trailing-newline"):
        r = client.get(path)
        assert r.status_code in (500, 503)
        d = r.json()["detail"]
        assert d["error_code"] == "internal_error"
        assert d["message"] == GENERIC_MESSAGE
        assert "SECRET" not in r.text


def test_real_handler_course_pronunciation_and_sentence_lab(monkeypatch):
    import routers.course_pronunciation as cp_router
    from services import sentence_lab_grader

    app = FastAPI()
    app.add_exception_handler(StarletteHTTPException, main.http_exception_handler)

    @app.get("/cp-502")
    async def cp_502():
        cp_router._raise(
            cp_svc.CoursePronunciationError(502, "Máy chấm phát âm chưa phản hồi. Bạn gửi lại sau ít phút")
        )

    @app.get("/cp-422")
    async def cp_422():
        cp_router._raise(cp_svc.CoursePronunciationError(422, "Thiếu file âm thanh."))

    @app.get("/sl-paused")
    async def sl_paused():
        monkeypatch.setattr(sentence_lab_grader.settings, "SENTENCE_LAB_ENABLED", False)
        sentence_lab_grader.ensure_enabled()

    @app.get("/sl-incomplete")
    async def sl_incomplete():
        raise HTTPException(503, {
            "error_code": "grader_incomplete",
            "message": "Máy chưa chấm được hết các câu nên bài chưa được nộp. Bạn bấm Nộp lại sau ít phút.",
            "grader_down": True,
        })

    client = TestClient(app, raise_server_exceptions=False)

    r502 = client.get("/cp-502")
    assert r502.status_code == 502
    d502 = r502.json()["detail"]
    assert d502["error_code"] == "course_pronunciation_failed"
    assert d502["message"] == "Máy chấm phát âm chưa phản hồi. Bạn gửi lại sau ít phút"
    assert not d502["message"].endswith(".")

    r422 = client.get("/cp-422")
    assert r422.status_code == 422
    assert r422.json()["detail"] == "Thiếu file âm thanh."

    r_paused = client.get("/sl-paused")
    assert r_paused.status_code == 503
    dp = r_paused.json()["detail"]
    assert dp["error_code"] == "sentence_lab_paused"
    assert dp["work_saved"] is True and dp["paused"] is True
    assert dp["message"] == "Phần chấm bài viết câu đang tạm dừng. Bạn quay lại sau nhé."

    r_inc = client.get("/sl-incomplete")
    assert r_inc.status_code == 503
    di = r_inc.json()["detail"]
    assert di["error_code"] == "grader_incomplete"
    assert di["grader_down"] is True


def test_real_handler_seven_503_safe_error_sites_never_leak_raw_exc(monkeypatch):
    import routers.admin_exam_content as aec_router
    import routers.admin_mock_exams as ame_router
    import routers.admin_writing_prompts as awp_router
    import routers.mock_exams as me_router

    secret = "RAW_PG_SECRET_TABLE_FOO"
    monkeypatch.setattr(me_router, "get_supabase_user", AsyncMock(return_value={"id": "u1"}))
    monkeypatch.setattr(me_router.svc, "list_open_exams", lambda _u: (_ for _ in ()).throw(me_svc.AudienceUnavailableError(secret)))
    monkeypatch.setattr(me_router, "_sitting_state_sync", lambda *_a: (_ for _ in ()).throw(me_svc.AudienceUnavailableError(secret)))
    monkeypatch.setattr(ame_router, "require_admin", AsyncMock(return_value={"id": "a1"}))
    monkeypatch.setattr(ame_router.svc, "advance_section", lambda *_a: (_ for _ in ()).throw(me_svc.MockExamError(secret)))
    monkeypatch.setattr(ame_router.svc, "collect_preflight", lambda *_a: (_ for _ in ()).throw(me_svc.MockExamError(secret)))
    monkeypatch.setattr(awp_router, "require_admin", AsyncMock(return_value={"id": "a1"}))
    monkeypatch.setattr(me_svc, "assert_can_unreserve", lambda *_a: (_ for _ in ()).throw(me_svc.MockExamError(secret)))
    monkeypatch.setattr(aec_router, "require_admin", AsyncMock(return_value={"id": "a1"}))
    monkeypatch.setattr(aec_router, "_guard_listening", AsyncMock(return_value=None))
    monkeypatch.setattr(aec_router.svc, "set_status", lambda *_a, **_k: (_ for _ in ()).throw(ec_svc.LifecycleLookupError(secret)))

    app = FastAPI()
    app.add_exception_handler(StarletteHTTPException, main.http_exception_handler)
    app.include_router(me_router.router)
    app.include_router(ame_router.router)
    app.include_router(awp_router.router)
    app.include_router(aec_router.router)
    client = TestClient(app, raise_server_exceptions=False)
    h = {"Authorization": "Bearer t"}

    checks = [
        ("GET", "/api/mock-exams", None, "audience_unavailable", me_svc._AUDIENCE_UNAVAILABLE_MESSAGE),
        ("GET", "/api/mock-exams/sittings/s1", None, "audience_unavailable", me_svc._AUDIENCE_UNAVAILABLE_MESSAGE),
        ("POST", "/admin/mock-exams/e1/advance", {"from_section": "listening"}, "mock_advance_failed",
         "Chưa chuyển được phần thi. Bạn tải lại trang để xem kỳ thi đang ở phần nào rồi thử lại."),
        ("POST", "/admin/mock-exams/e1/collect?from_section=listening", None, "mock_collect_preflight_failed",
         "Chưa thu được bài vì chưa đọc được danh sách bài. Bạn thử lại sau giây lát."),
        ("PATCH", "/admin/writing/prompts/00000000-0000-0000-0000-000000000001", {"exam_only": False}, "prompt_unreserve_check_failed",
         "Chưa kiểm tra được đề này có đang dùng cho kỳ thi nào không, nên chưa đổi. Bạn thử lại sau giây lát."),
        ("PATCH", "/admin/exam-content/reading/00000000-0000-0000-0000-000000000001/status", {"status": "archived"}, "content_lifecycle_check_failed",
         "Chưa kiểm tra được đề này có đang được giao hoặc dùng cho kỳ thi nào không, nên chưa đổi. Bạn thử lại sau giây lát."),
    ]
    for method, url, payload, code, msg in checks:
        res = client.request(method, url, json=payload, headers=h)
        assert res.status_code == 503, (url, res.status_code, res.text)
        assert secret not in res.text, (url, res.text)
        detail = res.json()["detail"]
        assert detail["error_code"] == code, (url, detail)
        assert detail["message"] == msg, (url, detail)
        assert detail.get("ref"), (url, detail)

    # Also test mock_exams._raise_for(AudienceUnavailableError)
    with pytest.raises(HTTPException) as exc_info:
        me_router._raise_for(me_svc.AudienceUnavailableError(secret))
    assert exc_info.value.status_code == 503
    assert exc_info.value.detail["error_code"] == "audience_unavailable"
    assert secret not in str(exc_info.value.detail)
