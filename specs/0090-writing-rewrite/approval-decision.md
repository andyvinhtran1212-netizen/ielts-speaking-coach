# Quyết định duyệt REWRITE-0090 (`D-058`, `G12-B01`) `[CHỜ ANDY DUYỆT]`

> **Trạng thái:** **CHỜ DUYỆT** — cập nhật lại ngày `2026-12-30` (`Mục: 1352 · D-1798`). Không ghi bất kỳ lời duyệt nào trong tệp này; `status` của spec vẫn là `draft`.

## Tóm tắt đề xuất để anh Andy xét

1. **Chọn model rẻ (`ANTHROPIC_MODEL_FAST` = `claude-haiku-5-5` vs `WRITING_FLASH_MODEL` = `gemini-3.8-flash` — chờ anh Andy chọn):**
   - Trong `backend/services/ai_pricing.py` và trang giá chính thức (ngày xem `2026-12-30`): `claude-haiku-5-5` có giá `$0,10/$0,50` mỗi 1M token (rẻ hơn **15×** so với `gemini-3.8-flash` từ `2027-01-01`: `$1,50/$7,50`, token suy nghĩ tính đúng giá output).
   - Đề xuất: chạy qua `services/ai_router.py` (`FEATURE_TIERS` hạng `fast`, `claude_compat.json_request_kwargs`) với **`claude-haiku-5-5` làm chính**, `gemini-3.8-flash` chỉ gọi khi nhà đầu trả **lỗi rõ** (`429`/`5xx`/từ chối/JSON hỏng — **không sau timeout**). Cổng `$0,03/lượt` chặn trên **TỔNG** cận trên cả hai nhà (`$0,018080 <= $0,03`).
2. **Trần chi phí tự đứng (không dựa vào `0033` đang tắt hay `1098` chưa vào):**
   - Giữ `3/đoạn` vĩnh viễn + `5/ngày` hoàn tất (`Asia/Saigon`), tách riêng `5` lần gọi/đoạn + **`8` lần gọi/ngày** (`billable_attempts` đếm số *lần gọi* nhà cung cấp).
   - Ở quy mô nhỏ (`N=5..10` học viên hoạt động), 1 tài khoản kịch trần `240` lần gọi/tháng chiếm `40–60%` tổng chi phí (`> 25%` = ĐỎ) -> cần giữ chặt trần ngày.
3. **Cổng chất lượng `FR-013`:** giữ câu hỏi cho anh Andy về việc dùng **bộ 10 đoạn tự viết trước** (không PII, `$0,0062–$0,1442` cho 10 đoạn dài kèm thinking tokens) thay vì 10 bài viết thật của học viên ở lượt thử đầu.
4. **Khác với `"Viết lại bài này"` (`WRITINGSELF-0106`):** nút cũ mở trình soạn viết cả bài mới; nút `"Viết lại đoạn này"` chỉ sửa từng đoạn tại chỗ tối đa `140` từ, đối chiếu 3 nhãn (`đã xử lý` / `còn` / `lỗi mới`), không chấm band, không trừ credit.

*(Ghi chú kỹ thuật: bảng lịch sử tạm ghi migration **`"xin số"`**, không tự chiếm số `482`.)*

## Trạng thái phê duyệt hiện tại

- **Chờ Andy duyệt** (chưa có lời duyệt; không sửa mã, không áp migration, không bật cờ `WRITING_REWRITE_ENABLED`).
