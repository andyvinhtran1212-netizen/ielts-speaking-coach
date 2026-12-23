"""Server-side Vietnamese notification copy renderer (NOTIFY-0079 / G11-T09).

Rules from specs/0079-learner-notifications/plan.md:
- Vietnamese, address learner as "bạn".
- Never include raw internal codes, emails, amounts, bands on course tests, or emoji.
- Never use forbidden commerce words ("mua", "bán", "giá", "đơn hàng").
- Expired courses use RENEW_LABEL ("Đăng ký lại").
"""

from __future__ import annotations

from typing import Any, Mapping, Optional

RENEW_LABEL = "Đăng ký lại"

_ORDER_STATUS_TEXT: dict[str, tuple[str, str | None]] = {
    "transfer_reported": (
        "Đã ghi nhận thông tin chuyển khoản",
        "Đơn đăng ký {order} của bạn đang được kiểm tra. Bạn sẽ nhận thông báo khi hoàn tất.",
    ),
    "needs_info": (
        "Đơn đăng ký cần bổ sung thông tin",
        "Bạn vui lòng kiểm tra và bổ sung thông tin cho đơn đăng ký {order}.",
    ),
    "confirmed": (
        "Khoá học đã được mở",
        "Đơn đăng ký {order} đã xác nhận. Bạn có thể bắt đầu học ngay.",
    ),
    "expired": (
        "Đơn đăng ký đã hết hạn giữ chỗ",
        "Đơn đăng ký {order} đã quá hạn giữ chỗ. Bạn có thể đăng ký lại khi sẵn sàng.",
    ),
    "cancelled": (
        "Đơn đăng ký đã được huỷ",
        "Đơn đăng ký {order} đã được huỷ theo yêu cầu hoặc hết hiệu lực.",
    ),
}


def _clean_text(value: Any, *, max_len: int = 120) -> str:
    text = str(value or "").strip()
    if len(text) > max_len:
        return text[: max_len - 1].rstrip() + "…"
    return text


def render(
    kind: str,
    params: Mapping[str, Any] | None,
    event_count: int = 1,
    *,
    broadcast: Mapping[str, Any] | None = None,
) -> tuple[str, Optional[str], Optional[str]]:
    """Return ``(title, body, action_label)`` rendered from safe ``params``."""
    p = params or {}
    count = max(int(event_count or 1), 1)
    assignment_title = _clean_text(p.get("assignment_title"))
    cohort_name = _clean_text(p.get("cohort_name"))
    product_title = _clean_text(p.get("product_title") or p.get("course_title"))
    exam_title = _clean_text(p.get("exam_title"))
    test_title = _clean_text(p.get("test_title"))
    task_label = _clean_text(p.get("task_label"))
    order_code = _clean_text(p.get("order_code"), max_len=40)

    if kind in ("reminder", "center_notice") and broadcast:
        b_title = _clean_text(broadcast.get("title"), max_len=120)
        b_body = _clean_text(broadcast.get("body"), max_len=1000) or None
        if b_title:
            return b_title, b_body, "Xem chi tiết"

    if kind == "assignment_new":
        if count > 1:
            where = f" ở lớp {cohort_name}" if cohort_name else ""
            return (
                f"Bạn có {count} bài tập mới{where}",
                "Hãy mở danh sách bài được giao để xem hạn nộp và bắt đầu làm.",
                "Xem bài tập",
            )
        title = f"Bài tập mới: {assignment_title}" if assignment_title else "Bạn có bài tập mới"
        body = f"Lớp {cohort_name} vừa giao bài mới cho bạn." if cohort_name else "Bạn vừa được giao một bài tập mới."
        return title, body, "Làm bài"

    if kind == "reminder":
        title = f"Giáo viên nhắc bài: {assignment_title}" if assignment_title else "Giáo viên nhắc bạn làm bài"
        return title, "Bạn nhớ hoàn thành bài được giao đúng hạn nhé.", "Mở bài"

    if kind == "center_notice":
        return "Thông báo từ trung tâm", "Bạn có một thông báo mới từ trung tâm.", "Xem chi tiết"

    if kind == "due_soon":
        if count > 1:
            return (
                f"{count} bài tập sắp đến hạn",
                "Bạn hãy kiểm tra lịch nộp để hoàn thành các bài còn thiếu đúng hạn.",
                "Xem bài tập",
            )
        title = f"Sắp đến hạn: {assignment_title}" if assignment_title else "Bạn có bài tập sắp đến hạn"
        return title, "Bài này sắp tới hạn nộp. Bạn nhớ gửi bài sớm nhé.", "Mở bài"

    if kind == "overdue":
        title = f"Đã quá hạn: {assignment_title}" if assignment_title else "Bạn có bài tập đã quá hạn"
        return title, "Bài tập này đã qua hạn nộp. Bạn hãy kiểm tra lại danh sách bài được giao.", "Xem bài"

    if kind == "result_ready":
        if count > 1:
            return (
                f"Bạn có {count} bài đã có kết quả",
                "Các bài đã được chấm xong. Bạn mở kết quả để xem nhận xét nhé.",
                "Xem kết quả",
            )
        title = f"Đã có kết quả: {task_label}" if task_label else "Bài của bạn đã có kết quả"
        return title, "Bạn có thể mở bài để xem nhận xét chi tiết.", "Xem kết quả"

    if kind == "course_test_released":
        title = f"Đã công bố kết quả: {test_title}" if test_title else "Bài kiểm tra khoá học đã có kết quả"
        return title, "Giáo viên đã công bố kết quả bài kiểm tra của bạn.", "Xem kết quả"

    if kind == "enrollment_order":
        to_status = str(p.get("to_status") or "").strip()
        template_title, template_body = _ORDER_STATUS_TEXT.get(
            to_status,
            ("Cập nhật đơn đăng ký", "Đơn đăng ký {order} của bạn có cập nhật mới."),
        )
        order_label = order_code or "của bạn"
        body = template_body.format(order=order_label) if template_body else None
        return template_title, body, "Xem đơn đăng ký"

    if kind == "credits_granted":
        credits = p.get("credits")
        count_txt = f" {int(credits)}" if isinstance(credits, (int, float)) and credits > 0 else ""
        where = f" cho {product_title}" if product_title else ""
        return (
            f"Bạn được cấp thêm{count_txt} lượt chấm",
            f"Số lượt chấm mới đã sẵn sàng{where}.",
            "Xem lượt chấm",
        )

    if kind == "course_expiring":
        title = f"Khoá học sắp hết hạn: {product_title}" if product_title else "Khoá học của bạn sắp hết hạn"
        return (
            title,
            "Đăng ký lại thì toàn bộ lượt chưa dùng sẽ được chuyển sang kỳ mới; không đăng ký lại thì lượt hết hiệu lực khi khoá hết hạn.",
            RENEW_LABEL,
        )

    if kind == "course_expired":
        title = f"Khoá học đã hết hạn: {product_title}" if product_title else "Khoá học của bạn đã hết hạn"
        return (
            title,
            "Bạn có thể đăng ký lại để tiếp tục học và sử dụng lộ trình của khoá.",
            RENEW_LABEL,
        )

    if kind == "credits_low":
        return (
            "Số lượt chấm sắp hết",
            "Bạn hãy kiểm tra số lượt còn lại trong trang Tài khoản.",
            "Xem lượt chấm",
        )

    if kind == "credits_out":
        title = f"Đã hết lượt chấm: {product_title}" if product_title else "Bạn đã hết lượt chấm"
        return title, "Bạn hãy kiểm tra lịch sử lượt trong trang Tài khoản.", "Xem lượt chấm"

    if kind == "mock_assigned":
        title = f"Bạn được giao kỳ thi: {exam_title}" if exam_title else "Bạn được giao kỳ thi thử mới"
        return title, "Hãy xem thời gian mở thi và chuẩn bị trước khi bắt đầu.", "Xem kỳ thi"

    if kind == "mock_closing":
        title = f"Kỳ thi sắp đóng: {exam_title}" if exam_title else "Kỳ thi thử sắp đóng"
        return title, "Bạn chưa bắt đầu làm bài. Hãy vào thi trước khi kỳ thi đóng nhé.", "Vào thi"

    if kind == "mock_result":
        title = f"Đã có kết quả thi thử: {exam_title}" if exam_title else "Kỳ thi thử đã có kết quả"
        return title, "Giáo viên đã trả kết quả cho phần thi của bạn.", "Xem kết quả"

    if kind == "feedback_reply":
        return "Bạn có phản hồi mới", "Giáo viên đã trả lời góp ý của bạn.", "Xem phản hồi"

    if kind == "maintenance":
        return "Thông báo bảo trì hệ thống", "Hệ thống sẽ bảo trì định kỳ trong thời gian ngắn.", "Xem chi tiết"

    if kind == "survey_open":
        return "Có khảo sát mới dành cho bạn", "Ý kiến của bạn giúp chúng mình cải thiện chất lượng học tập.", "Làm khảo sát"

    if kind == "survey_reminder":
        return "Nhắc bạn hoàn thành khảo sát", "Khảo sát vẫn đang mở và chỉ mất vài phút.", "Làm khảo sát"

    return "Thông báo mới", "Bạn có một thông báo mới.", "Xem chi tiết"
