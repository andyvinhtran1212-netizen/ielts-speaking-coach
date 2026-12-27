"""Safe Vietnamese 422 message builder for FastAPI RequestValidationError (1163 / D-1521).

Security invariants (PC-J188, F10, 1163):
- NEVER echo user-supplied ``input`` values or raw ``ctx`` dicts.
- Only include numeric bounds from ``ctx`` when ``isinstance(v, (int, float))``
  and ``not isinstance(v, bool)`` and ``math.isfinite(v)``.
- Only display field names looked up in ``FIELD_LABELS`` — never raw ``loc``
  segments (which can carry arbitrary dict keys or user-supplied names).
- Only forward ``value_error`` text when it matches ``ALLOWED_VALUE_ERRORS``
  verbatim (exact full-string equality, after stripping Pydantic v2's
  ``"Value error, "`` prefix).
"""
from __future__ import annotations

import math
from typing import Any, Mapping, Sequence

GENERIC_VALIDATION_MESSAGE = "Có ô chưa đúng, hãy xem lại rồi gửi lại."

# Exact-string allowlist for custom ValueError messages that are guaranteed free
# of user input (includes 1155 and 1158 verbatim).
ALLOWED_VALUE_ERRORS: frozenset[str] = frozenset({
    "Năm của ngày này chưa đúng. Hãy nhập đủ bốn chữ số, ví dụ 2026.",
    "Mã cũ có hạn sai năm. Hãy cấp mã mới cho người này ở trang Người dùng.",
})

# Vietnamese user-facing labels for staff/shared form fields.
# Keys NOT listed here intentionally fall back to GENERIC_VALIDATION_MESSAGE.
FIELD_LABELS: dict[str, str] = {
    # Chung / Lớp / Khoá / Bài giao
    "title": "tiêu đề",
    "short_title": "tiêu đề ngắn",
    "title_en": "tiêu đề tiếng Anh",
    "name": "tên",
    "slug": "đường dẫn ngắn",
    "code": "mã",
    "code_prefix": "tiền tố mã",
    "confirm_code": "mã xác nhận",
    "confirm_title": "tiêu đề xác nhận",
    "confirm_order_code": "mã đơn xác nhận",
    "reason": "lý do",
    "description": "mô tả",
    "summary": "tóm tắt",
    "instructions": "hướng dẫn",
    "notes": "ghi chú",
    "note": "ghi chú",
    "instructor_note": "ghi chú giáo viên",
    "category": "danh mục",
    "topic_slug": "chủ đề",
    "tags": "thẻ",
    "status": "trạng thái",
    "published": "trạng thái xuất bản",
    "is_published": "trạng thái xuất bản",
    "is_active": "trạng thái hoạt động",
    "is_public": "trạng thái công khai",
    "enabled": "trạng thái bật/tắt",
    "action": "thao tác",
    "next_action": "hành động tiếp theo",
    "kind": "loại",
    "mode": "chế độ",
    "method": "phương thức",
    "part": "phần",
    "task_type": "loại bài",
    "analysis_level": "mức phân tích",
    "skills": "kỹ năng",
    "grammar_focus": "trọng tâm ngữ pháp",
    "display_order": "thứ tự hiển thị",
    "sort_order": "thứ tự sắp xếp",
    "order_num": "số thứ tự",
    "order": "thứ tự",
    "lesson_no": "số bài học",
    "count": "số lượng",
    "expected_count": "số lượng dự kiến",
    "expected_student_count": "số học viên dự kiến",
    "ids": "danh sách mã đã chọn",
    "cohort_id": "lớp học",
    "cohort_ids": "danh sách lớp học",
    "course_id": "khoá học",
    "product_id": "gói khoá học",
    "content_id": "nội dung",
    "topic_ids": "danh sách chủ đề",
    "prompt_ids": "danh sách đề bài",
    "essay_ids": "danh sách bài viết",
    "sitting_ids": "danh sách lượt thi",
    "student_id": "mã học viên",
    "student_ids": "danh sách học viên",
    "user_id": "người dùng",
    "from_user_id": "người dùng nguồn",
    "to_user_id": "người dùng đích",
    # Thời hạn / Số ngày / Tín dụng / Tiền
    "days": "số ngày",
    "due_days": "số ngày làm bài",
    "deadline": "hạn nộp",
    "due_at": "hạn nộp",
    "expires_at": "ngày hết hạn",
    "access_days": "số ngày truy cập",
    "grant_days": "số ngày cấp thêm",
    "credit_valid_days": "số ngày hiệu lực lượt chấm",
    "review_sla_days": "số ngày hẹn trả bài",
    "credits": "số lượt chấm",
    "ai_credits": "số lượt chấm AI",
    "grant_credits": "số lượt chấm cấp thêm",
    "credits_per_member": "số lượt chấm mỗi học viên",
    "session_limit": "giới hạn số phiên",
    "time_limit_minutes": "thời gian làm bài (phút)",
    "total_minutes": "tổng thời gian (phút)",
    "reading_minutes": "thời gian Reading (phút)",
    "writing_minutes": "thời gian Writing (phút)",
    "pass_pct": "tỷ lệ đạt (%)",
    "retake_size": "số câu thi lại",
    "delta": "mức thay đổi",
    "tuition_vnd": "học phí (VNĐ)",
    "price_vnd": "giá (VNĐ)",
    "received_vnd": "số tiền đã nhận (VNĐ)",
    "amount_vnd": "số tiền (VNĐ)",
    # Học viên / Người dùng / Thư
    "full_name": "họ tên",
    "display_name": "tên hiển thị",
    "student_code": "mã học viên",
    "email": "email",
    "message": "nội dung tin nhắn",
    "body": "nội dung",
    "body_markdown": "nội dung văn bản",
    "source_markdown": "nội dung nguồn",
    "issue": "vấn đề cần xử lý",
    "weekly_schedule": "lịch học hàng tuần",
    "rating": "đánh giá",
    # Điểm số / Chấm bài
    "target_band": "điểm mục tiêu",
    "current_band_estimate": "ước lượng điểm hiện tại",
    "overall_band": "điểm tổng",
    "overall_band_score": "điểm tổng",
    "examiner_comment_vi": "nhận xét của giáo viên",
    "mainCriterion": "tiêu chí chính",
    "coherenceCohesion": "điểm mạch lạc và liên kết",
    "lexicalResource": "điểm từ vựng",
    "grammaticalRange": "điểm ngữ pháp",
    # Nội dung Writing / Speaking / Vocab / Listening
    "prompt_text": "đề bài",
    "essay_text": "nội dung bài viết",
    "prompt_image_url": "đường dẫn ảnh đề bài",
    "headword": "từ vựng",
    "display_headword": "từ vựng hiển thị",
    "gloss_vi": "nghĩa tiếng Việt",
    "pronunciation": "phiên âm",
    "original_word": "từ gốc",
    "lemma": "từ nguyên mẫu",
    "unit_slug": "mã bài từ vựng",
    "target_level": "trình độ mục tiêu",
    "context_sentence": "câu ngữ cảnh",
    "target_answer": "đáp án",
    "hint": "gợi ý",
    "sense_key": "mã nghĩa từ",
    "construction_key": "cấu trúc ngữ pháp",
    "communicative_function": "chức năng giao tiếp",
    "context_key": "ngữ cảnh",
    "sources": "nguồn dữ liệu",
    "tasks": "danh sách nhiệm vụ",
    "groups": "danh sách nhóm",
    "features": "danh sách tính năng",
    "attachments": "tệp đính kèm",
    "q": "từ khoá tìm kiếm",
    "changes": "nội dung thay đổi",
    "preferred_provider": "nhà cung cấp AI ưu tiên",
    "anthropic_model": "mô hình AI",
}

_MAX_FIELDS = 2


def _safe_number(value: Any) -> int | float | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, float) and math.isfinite(value):
        if value.is_integer():
            return int(value)
        return value
    return None


def _fmt_num(value: int | float) -> str:
    return str(value)


def _capitalize_first(text: str) -> str:
    if not text:
        return text
    return text[0].upper() + text[1:]


_HTTP_LOC_PREFIXES = frozenset({"body", "query", "path", "header", "cookie"})


def _lookup_field_label(loc: Any) -> tuple[str | None, bool]:
    """Resolve the rightmost known field segment in ``loc`` through FIELD_LABELS.

    Returns ``(label, exact)``. ``exact`` is False when the field at fault is a
    deeper one without a label: the known label then only names where to look,
    so the caller must not say the outer field itself is missing or too long.

    Skips FastAPI's leading HTTP source prefix (``body``/``query``/``path``/
    ``header``/``cookie``) so an unknown field under ``("body", "foo")`` never
    accidentally resolves to the label for ``"body"``. Never returns raw
    segments from ``loc`` so user-supplied dict keys or unknown field
    identifiers cannot leak into the response message.
    """
    if not isinstance(loc, (list, tuple)) or not loc:
        return None, False
    parts = loc[1:] if loc[0] in _HTTP_LOC_PREFIXES else loc
    names = [part for part in parts if isinstance(part, str)]
    for depth, part in enumerate(reversed(names)):
        if part in FIELD_LABELS:
            return FIELD_LABELS[part], depth == 0
    return None, False


def _allowed_value_error(msg: Any) -> str | None:
    if not isinstance(msg, str):
        return None
    cleaned = msg.strip()
    if cleaned.startswith("Value error, "):
        cleaned = cleaned[len("Value error, "):].strip()
    if cleaned in ALLOWED_VALUE_ERRORS:
        return cleaned
    return None


def _format_single_error(err: Mapping[str, Any]) -> tuple[str | None, str | None, str]:
    """Return ``(kind, label_or_none, sentence)`` for one Pydantic error dict."""
    err_type = str(err.get("type") or "")
    label, exact = _lookup_field_label(err.get("loc"))
    ctx = err.get("ctx")
    ctx_map = ctx if isinstance(ctx, Mapping) else {}

    if err_type == "value_error":
        allowed = _allowed_value_error(err.get("msg"))
        if allowed is not None:
            return ("value_error", label, allowed)

    if label is None:
        return ("unknown", None, GENERIC_VALIDATION_MESSAGE)

    if not exact:
        return ("inside", label, f"Có chỗ chưa đúng trong {label}.")

    cap = _capitalize_first(label)

    if err_type == "missing":
        return ("missing", label, f"Còn thiếu: {label}.")
    if err_type == "string_too_long":
        n = _safe_number(ctx_map.get("max_length"))
        if n is not None:
            return (err_type, label, f"{cap} dài quá {_fmt_num(n)} ký tự.")
        return (err_type, label, f"{cap} quá dài.")
    if err_type == "string_too_short":
        n = _safe_number(ctx_map.get("min_length"))
        if n == 1:
            return (err_type, label, f"{cap} không được để trống.")
        if n is not None:
            return (err_type, label, f"{cap} phải có ít nhất {_fmt_num(n)} ký tự.")
        return (err_type, label, f"{cap} quá ngắn.")
    if err_type == "greater_than_equal":
        n = _safe_number(ctx_map.get("ge"))
        if n is not None:
            return (err_type, label, f"{cap} phải từ {_fmt_num(n)} trở lên.")
        return (err_type, label, f"{cap} quá nhỏ.")
    if err_type == "greater_than":
        n = _safe_number(ctx_map.get("gt"))
        if n is not None:
            return (err_type, label, f"{cap} phải lớn hơn {_fmt_num(n)}.")
        return (err_type, label, f"{cap} quá nhỏ.")
    if err_type == "less_than_equal":
        n = _safe_number(ctx_map.get("le"))
        if n is not None:
            return (err_type, label, f"{cap} không được lớn hơn {_fmt_num(n)}.")
        return (err_type, label, f"{cap} quá lớn.")
    if err_type == "less_than":
        n = _safe_number(ctx_map.get("lt"))
        if n is not None:
            return (err_type, label, f"{cap} phải nhỏ hơn {_fmt_num(n)}.")
        return (err_type, label, f"{cap} quá lớn.")
    if err_type in ("int_parsing", "int_from_float"):
        return (err_type, label, f"{cap} phải là số nguyên.")
    if err_type == "float_parsing":
        return (err_type, label, f"{cap} phải là số.")
    if err_type == "bool_parsing":
        return (err_type, label, f"{cap} phải là đúng hoặc sai.")
    if err_type == "string_type":
        return (err_type, label, f"{cap} phải là văn bản.")
    if err_type == "list_type":
        return (err_type, label, f"{cap} chưa đúng định dạng danh sách.")
    if err_type == "too_short":
        n = _safe_number(ctx_map.get("min_length"))
        if n is not None:
            return (err_type, label, f"{cap} cần ít nhất {_fmt_num(n)} mục.")
        return (err_type, label, f"{cap} chưa đủ số mục.")
    if err_type == "too_long":
        n = _safe_number(ctx_map.get("max_length"))
        if n is not None:
            return (err_type, label, f"{cap} tối đa {_fmt_num(n)} mục.")
        return (err_type, label, f"{cap} có quá nhiều mục.")
    if err_type in ("literal_error", "enum"):
        return (err_type, label, f"{cap} có giá trị không hợp lệ.")
    if err_type in (
        "date_parsing",
        "datetime_parsing",
        "date_from_datetime_parsing",
        "datetime_from_date_parsing",
    ):
        return (err_type, label, f"{cap} chưa đúng định dạng ngày.")
    return (err_type, label, f"{cap} chưa hợp lệ.")


def format_validation_message(errors: Sequence[Mapping[str, Any]]) -> str:
    """Build one safe Vietnamese summary message mentioning at most 2 fields."""
    if not errors:
        return GENERIC_VALIDATION_MESSAGE

    missing_labels: list[str] = []
    sentences: list[str] = []
    seen_labels: set[str] = set()
    has_generic = False

    for err in errors:
        if not isinstance(err, Mapping):
            has_generic = True
            continue
        kind, label, sentence = _format_single_error(err)
        if kind == "unknown":
            has_generic = True
            continue
        if kind == "value_error" and sentence in ALLOWED_VALUE_ERRORS:
            if sentence not in sentences:
                sentences.append(sentence)
            if len(sentences) >= _MAX_FIELDS:
                break
            continue
        if label is not None and label in seen_labels:
            continue
        if label is not None:
            seen_labels.add(label)
        if kind == "missing" and label is not None:
            missing_labels.append(label)
        else:
            sentences.append(sentence)
        if len(missing_labels) + len(sentences) >= _MAX_FIELDS:
            break

    parts: list[str] = []
    if missing_labels:
        joined = ", ".join(missing_labels[:_MAX_FIELDS])
        parts.append(f"Còn thiếu: {joined}.")
    remaining = max(0, _MAX_FIELDS - len(missing_labels))
    if remaining > 0 and sentences:
        parts.extend(sentences[:remaining])

    if parts:
        return " ".join(parts)
    return GENERIC_VALIDATION_MESSAGE if has_generic else GENERIC_VALIDATION_MESSAGE
