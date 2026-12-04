# Rollout and rollback

## Preconditions

- `WRITINGSELF-0106` được đưa vào `staging` trước, kế tiếp là `plan.md` chi tiết (`K-D20b`) rồi mới cài đặt mã (`K-D20c`).
- Hai cờ điều khiển riêng biệt ở backend/runtime:
  1. `WRITING_PROMPT_BANK_ENABLED` (cờ Kho đề hiện có) phải bật ở môi trường muốn dùng tự luyện.
  2. Cờ tự luyện Writing riêng (`FR-002`) phải **mặc định tắt** ở mọi môi trường (local, staging, production).
- Nếu `K-D20b` xác định cần migration bảng/cột cho bài tự luyện và đếm suất ngày, migration phải theo quy trình staging-first kèm advisory lock trước khi chạy trên production.

## Staging

- Merge code với cờ tự luyện ở trạng thái tắt; kiểm tra mọi luồng bài giao lớp học hoạt động y hệt trước đó.
- Xin Andy duyệt riêng trước khi áp migration (nếu có), bật `WRITING_PROMPT_BANK_ENABLED` + cờ tự luyện trên staging, và kiểm thử trực tiếp: nộp 3 bài thành công, bài thứ 4 bị chặn trước khi tạo việc chấm (0 AI call), phiếu kết quả có `"Viết lại bài này"` mở đúng đề.

## Production

- Mọi bước promote lên `main`, áp migration (nếu có), và bật cờ tự luyện trên production thuộc vùng Red Zone (`D-013`, `D-015`) và cần Andy duyệt rõ ràng.
- Theo dõi log lỗi nộp bài, tỷ lệ từ chối giới hạn ngày và chi phí AI sau khi mở.

## Rollback and repair

- **Rollback tức thì:** Tắt cờ tự luyện trên môi trường sự cố -> mọi nút `"Viết đề này"` / `"Viết lại bài này"` ẩn ngay và API tự luyện từ chối tạo/nộp bài mới (`FR-002`), không ảnh hưởng bài giao lớp học hay phiếu kết quả đã chấm.
- Bài tự luyện đã nộp vẫn giữ được trong "Bài đã viết"; nháp đang viết dở vẫn đọc/sao chép được.

## Observability

- Log sự kiện tạo/nộp bài tự luyện, mã lỗi vượt giới hạn `3 bài/ngày`, mã lỗi đề không hợp lệ / quyền `403`, giữ nguyên correlation ID request và không log nội dung bài viết hay email PII.
