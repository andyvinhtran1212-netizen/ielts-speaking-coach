# Quyết định duyệt REWRITE-0090 (`D-058`, `G12-B01`) `[CHỜ ANDY DUYỆT]`

Hướng thu gọn của tính năng sửa lỗi và viết lại từng đoạn Writing đã được Andy chốt nguyên tắc tại `D-058` (`AVER-TIEN-DO/02-DECISIONS.md`) dựa trên `71-so-loi-va-viet-lai.md` (Phần B):

1. Dùng mô hình flash rẻ sẵn có trong codebase (`settings.WRITING_FLASH_MODEL`, mặc định `gemini-3.8-flash`) qua `ai_budget` + `ai_usage_logger`, đặt ngưỡng chi phí tham chiếu tối đa `$0.03`/lượt.
2. Giới hạn nghiệp vụ hoàn tất tối đa **3 lần/đoạn** (khoá vĩnh viễn theo đoạn, không mở lại qua đêm) và **5 lần/ngày/học viên** (giờ `Asia/Saigon`, mở lại `00:00`), tách biệt khỏi hạn mức 3 bài tự luyện/ngày (`D-020`), **không trừ lượt credit** (`fn_credit_reserve` / `first_free` bị loại bỏ).
   - **Tham số đề xuất trình Andy duyệt cùng spec (tách biệt với 3/5 hoàn tất):** trần **lượt gọi có thể tính phí** (`WRITING_REWRITE_MAX_BILLABLE_PER_PARAGRAPH = 5` và `WRITING_REWRITE_MAX_BILLABLE_PER_DAY = 8`) để chặn vòng lặp retry sau timeout/lỗi mà vẫn bảo đảm lỗi AI không trừ suất `3/5` trong ngưỡng hợp lý.
3. Trả đối chiếu ngay trên cả bài lớp và bài tự luyện (không hàng chờ giáo viên), chỉ gồm 3 nhãn `đã xử lý` / `còn` / `lỗi mới` kèm `"Đây không phải điểm"` (không chấm band).
4. Bắt buộc có 2 lớp kiểm chứng deterministic: hạ `đã xử lý -> còn` nếu câu trích không có thật trong bản viết lại (`quote verification`), và kiểm trùng cụm 8 từ liên tiếp với cả `improvedEssay` lẫn `sentenceRewrites` (`"trùng bản sửa"`).
5. Hoãn `"Bài của tôi đứng đâu"` (`G12-B04` / `library_sample_id`), bỏ bảng thông báo `NOTIFY-0079`, giữ nguyên nút `"Viết lại bài này"` (`WRITINGSELF-0106`).

## Trạng thái phê duyệt hiện tại

- **Chờ Andy duyệt `specs/0090-writing-rewrite/spec.md`** (`draft -> approved`) để đội mở PR cài đặt `G12-B02` (migration `482` + dịch vụ backend).
- PR này (`K-G12-B01-SPEC`) chỉ thêm tài liệu spec, `0` thay đổi mã nguồn ứng dụng hay migration. Mọi bước áp migration `482`, bật cờ `WRITING_REWRITE_ENABLED` trên staging/production đều thuộc vùng Red Zone (`D-013`, `D-015`) và cần quyết định riêng của Andy.
