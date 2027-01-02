"""Unit tests for Mục 1163 · D-1521 (safe Vietnamese 422 validation handler)."""
from __future__ import annotations

import asyncio
import json

from fastapi import Body
from fastapi.exceptions import RequestValidationError
from pydantic import BaseModel, Field, field_validator
from starlette.requests import Request

import main
from services.validation_messages import (
    GENERIC_VALIDATION_MESSAGE,
    format_validation_message,
)


def _dummy_request() -> Request:
    scope = {
        "type": "http",
        "method": "POST",
        "path": "/admin/test",
        "headers": [],
        "query_string": b"",
    }
    return Request(scope)


def _run(coro):
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


def test_handler_keeps_detail_adds_message_and_never_echoes_secret_input_or_ctx():
    secret_input = "SUPER_SECRET_PASSWORD_987654"
    secret_ctx = "CTX_SECRET_TOKEN_111222"
    secret_key = "USER_CONTROLLED_DICT_KEY_333444"

    exc = RequestValidationError([
        {
            "type": "string_too_long",
            "loc": ("body", "title"),
            "msg": "String should have at most 200 characters",
            "input": secret_input,
            "ctx": {"max_length": 200, "secret": secret_ctx},
        },
        {
            "type": "greater_than_equal",
            "loc": ("body", secret_key),
            "msg": "Input should be greater than or equal to 0",
            "input": secret_input,
            "ctx": {"ge": 0, "leak": secret_ctx},
        },
    ])

    resp = _run(main.request_validation_handler(_dummy_request(), exc))
    assert resp.status_code == 422
    body_text = resp.body.decode("utf-8")
    assert secret_input not in body_text
    assert secret_ctx not in body_text

    payload = json.loads(body_text)
    assert "detail" in payload and "message" in payload
    assert payload["message"] == "Tiêu đề dài quá 200 ký tự."
    assert secret_key not in payload["message"]
    assert isinstance(payload["detail"], list) and len(payload["detail"]) == 2
    for item in payload["detail"]:
        assert set(item.keys()) == {"loc", "msg", "type"}


def test_max_two_fields_and_missing_grouping():
    errors = [
        {"type": "missing", "loc": ("body", "student_code"), "msg": "Field required"},
        {"type": "missing", "loc": ("body", "full_name"), "msg": "Field required"},
        {"type": "missing", "loc": ("body", "email"), "msg": "Field required"},
        {"type": "string_too_long", "loc": ("body", "title"), "msg": "too long", "ctx": {"max_length": 100}},
    ]
    msg = format_validation_message(errors)
    assert msg == "Còn thiếu: mã học viên, họ tên."
    assert "email" not in msg
    assert "tiêu đề" not in msg


def test_mixed_missing_and_constraint_max_two():
    errors = [
        {"type": "missing", "loc": ("body", "student_code"), "msg": "Field required"},
        {"type": "greater_than_equal", "loc": ("body", "target_band"), "msg": "too small", "ctx": {"ge": 0}},
        {"type": "less_than_equal", "loc": ("body", "count"), "msg": "too large", "ctx": {"le": 50}},
    ]
    msg = format_validation_message(errors)
    assert msg == "Còn thiếu: mã học viên. Điểm mục tiêu phải từ 0 trở lên."
    assert "Số lượng" not in msg


def test_unknown_field_falls_back_to_generic_without_technical_name():
    msg = format_validation_message([
        {"type": "int_parsing", "loc": ("body", "internal_xyz_token_99"), "msg": "Input should be a valid integer"},
    ])
    assert msg == GENERIC_VALIDATION_MESSAGE
    assert "internal_xyz_token_99" not in msg


def test_value_error_exact_allowlist_only():
    # 1155 exact allowed message passes (with Pydantic v2 prefix stripped)
    allowed_1155 = "Năm của ngày này chưa đúng. Hãy nhập đủ bốn chữ số, ví dụ 2026."
    assert format_validation_message([
        {"type": "value_error", "loc": ("body", "deadline"), "msg": f"Value error, {allowed_1155}"},
    ]) == allowed_1155

    # 1158 exact allowed message passes
    allowed_1158 = "Mã cũ có hạn sai năm. Hãy cấp mã mới cho người này ở trang Người dùng."
    assert format_validation_message([
        {"type": "value_error", "loc": ("body", "expires_at"), "msg": allowed_1158},
    ]) == allowed_1158

    # Arbitrary value_error containing user input MUST NOT be forwarded
    secret = "BAD_USER_VALUE_42"
    msg = format_validation_message([
        {"type": "value_error", "loc": ("body", "reason"), "msg": f"Value error, bad input: {secret}"},
    ])
    assert secret not in msg
    assert msg == "Lý do chưa hợp lệ."

    # Even a near-match containing extra text is rejected
    msg_near = format_validation_message([
        {"type": "value_error", "loc": ("body", "deadline"), "msg": f"{allowed_1155} ({secret})"},
    ])
    assert secret not in msg_near
    assert msg_near == "Hạn nộp chưa hợp lệ."


def test_non_finite_limits_and_boolean_limits_ignored():
    for bad_lim in (float("nan"), float("inf"), float("-inf"), True, False, "200"):
        msg = format_validation_message([
            {"type": "string_too_long", "loc": ("body", "title"), "msg": "too long", "ctx": {"max_length": bad_lim}},
        ])
        assert msg == "Tiêu đề quá dài."
        assert "nan" not in msg.lower()
        assert "inf" not in msg.lower()
        assert "True" not in msg
        assert "200" not in msg


def test_numeric_and_string_error_types_from_real_pydantic_models():
    class _StaffSample(BaseModel):
        title: str = Field(..., min_length=1, max_length=200)
        target_band: float = Field(..., ge=0, le=9)
        count: int = Field(..., gt=0)

        @field_validator("title")
        @classmethod
        def _reject_bad(cls, v: str) -> str:
            return v

    from pydantic import ValidationError
    cases = [
        ({"title": "x" * 201, "target_band": 6.5, "count": 1}, "Tiêu đề dài quá 200 ký tự."),
        ({"title": "", "target_band": 6.5, "count": 1}, "Tiêu đề không được để trống."),
        ({"title": "ok", "target_band": -1, "count": 1}, "Điểm mục tiêu phải từ 0 trở lên."),
        ({"title": "ok", "target_band": 10, "count": 1}, "Điểm mục tiêu không được lớn hơn 9."),
        ({"title": "ok", "target_band": 6.5, "count": 0}, "Số lượng phải lớn hơn 0."),
        ({"title": "ok", "target_band": 6.5, "count": "abc"}, "Số lượng phải là số nguyên."),
    ]
    for payload, expected in cases:
        try:
            _StaffSample.model_validate(payload)
            raise AssertionError(f"Expected ValidationError for {payload}")
        except ValidationError as exc:
            assert format_validation_message(exc.errors()) == expected


def test_handler_json_safe_non_finite_input_still_works():
    exc = RequestValidationError([
        {
            "type": "float_parsing",
            "loc": ("body", "target_band"),
            "msg": "Input should be a valid number",
            "input": float("nan"),
        }
    ])
    resp = _run(main.request_validation_handler(_dummy_request(), exc))
    assert resp.status_code == 422
    payload = json.loads(resp.body.decode("utf-8"))
    assert payload["message"] == "Điểm mục tiêu phải là số."
    assert payload["detail"][0]["type"] == "float_parsing"


def test_a_nested_field_without_a_label_never_blames_the_outer_field():
    from pydantic import ValidationError
    from routers.admin_class_lessons import LessonCreate

    def message(attachment: dict) -> str:
        try:
            LessonCreate.model_validate({"title": "Buổi 1", "attachments": [attachment]})
        except ValidationError as exc:
            return format_validation_message(
                [{**e, "loc": ("body", *e["loc"])} for e in exc.errors()])
        raise AssertionError("expected a validation error")

    for bad in ({}, {"label": "", "url": "https://example.test/a"},
                {"label": "x" * 5000, "url": "https://example.test/a"}):
        assert message(bad) == "Có chỗ chưa đúng trong tệp đính kèm."


def test_a_decimal_in_a_whole_number_field_and_a_missing_body():
    assert format_validation_message([
        {"type": "int_from_float", "loc": ("body", "count"), "msg": "no fraction"},
    ]) == "Số lượng phải là số nguyên."
    assert format_validation_message([
        {"type": "missing", "loc": ("body",), "msg": "Field required"},
    ]) == GENERIC_VALIDATION_MESSAGE


def test_renamed_staff_field_labels_2345():
    from services.validation_messages import format_validation_message

    assert format_validation_message([{"type": "missing", "loc": ("body", "session_limit"), "msg": "Field required"}]) == "Còn thiếu: giới hạn lượt."
    assert format_validation_message([{"type": "missing", "loc": ("body", "retake_size"), "msg": "Field required"}]) == "Còn thiếu: số câu kiểm tra lại."
    assert format_validation_message([{"type": "missing", "loc": ("body", "pass_pct"), "msg": "Field required"}]) == "Còn thiếu: ngưỡng đạt (%)."
    assert format_validation_message([{"type": "missing", "loc": ("body", "instructions"), "msg": "Field required"}]) == "Còn thiếu: dặn dò."
    assert format_validation_message([{"type": "missing", "loc": ("body", "title"), "msg": "Field required"}]) == "Còn thiếu: tiêu đề."
