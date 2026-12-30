# Rollout and rollback

## Preconditions

- Spec `REWRITE-0090` đã được Andy duyệt ngày `30/12/2026` (`approval-decision.md`). **Chưa chạy migration, chưa bật cờ**; mỗi việc cần dòng duyệt riêng của anh Andy.
- Cờ `WRITING_REWRITE_ENABLED` mặc định `false` ở mọi môi trường (local, staging, production).
- Migration bảng `writing_paragraph_rewrites` (**`"xin số"`** trước khi tạo file SQL, không tự chiếm số `482`) kèm cập nhật `backend/services/account_data_inventory.py` phải đạt kiểm tra PG16 và RLS trước khi áp trên staging.
- Ngân sách AI (`0033` đang tắt, `1098` chưa vào `staging`) **không** được coi là lớp chắn duy nhất: các trần `3/đoạn`, `5/ngày` hoàn tất và `5/đoạn`, `8/ngày` lượt tính phí phải tự đứng được.
- Lượt gọi đi qua `services/ai_router.py` (`FEATURE_TIERS` hạng `fast`, `claude_compat.json_request_kwargs`; **`claude-haiku-5-5` chạy chính, `gemini-3.8-flash` dự phòng khi lỗi rõ**); chỉ fallback khi lỗi rõ (`429`/`5xx`/từ chối/JSON hỏng), **không sau timeout**; cổng `$0,03/lượt` chặn trên TỔNG cận trên cả hai nhà (`$0,018080 <= $0,03`).

## Staging

- Merge code với `WRITING_REWRITE_ENABLED=false`, xác nhận luồng bài giao và tự luyện (`WRITINGSELF-0106`) không đổi.
- Chưa chạy migration và chưa bật cờ; mỗi việc (áp migration `"xin số"` trên staging, bật `WRITING_REWRITE_ENABLED=true` trên staging) cần dòng duyệt riêng của anh Andy (`D-013`, `D-015`).
- Lượt thử đầu chạy bộ **`10` đoạn đội tự viết (`0` PII, `FR-013`)** trên staging (`G12-B06`), kiểm tra: chia đoạn và `"nhận xét chung"`, 0 ca `đã xử lý` bịa quote, phát hiện trùng 8 từ với `improvedEssay`/`sentenceRewrites`, và chi phí đo trong `ai_usage_logger` dưới `$0.03`/lượt.
- Bấm thử trực tiếp trên `https://staging.averlearning.com` (`D-021`, `1280px` & `390px`, light/dark): nộp thử đoạn <= 140 từ, kiểm nháp khi lỗi, kiểm chạm trần `3/đoạn` và `5/ngày` không gọi AI.

## Production

- Mọi bước promote code lên `main`, áp migration (`"xin số"`), hoặc bật `WRITING_REWRITE_ENABLED=true` trên production thuộc vùng Red Zone (`D-013`, `D-015`) và mỗi việc cần dòng duyệt riêng của Andy.
- Khi được phép bật, theo dõi sát chi phí thực trên `ai_usage_logger`, tỷ lệ bị `quote verification` hạ nhãn (`đã xử lý -> còn`), và tỷ lệ cờ `"trùng bản sửa"` trong tuần đầu.

## Rollback and repair

- **Rollback tức thì:** Tắt `WRITING_REWRITE_ENABLED=false` ở biến môi trường; toàn bộ nút `"Viết lại đoạn này"` ẩn ngay và API viết lại đoạn từ chối yêu cầu mới, không chạm tới phiếu kết quả, điểm số hay nút `"Viết lại bài này"`.
- **Dữ liệu và sửa lỗi:** Bảng `writing_paragraph_rewrites` tách rời khỏi `writing_essays` và `writing_feedback`, nên tắt cờ hoặc giữ nguyên dữ liệu lịch sử đã lưu không gây lỗi đọc bài viết; lỗi gọi AI không ghi bản hoàn tất và tự hoàn suất chưa dùng.

## Observability

- Ghi log sự kiện có correlation `request_id` (không log nội dung bài viết PII): lượt gọi thành công/thất bại/`timed_out`, từ chối vượt dự toán cận trên `> $0.03` hoặc thiếu dự toán, lý do từ chối trần `3/đoạn` / `5/ngày` (`Asia/Saigon`) / trần lượt có thể tính phí, số mục bị hạ nhãn bởi `quote verification`, số ca gắn `"trùng bản sửa"`, và tổng token/chi phí qua `ai_usage_logger` (`feature = "writing_paragraph_rewrite"`).
