# Approval decision — REWRITE-0090 (`D-058`, `G12-B01`)

- **Approver:** Andy
- **Date:** 2026-12-30 22:52 (Asia/Ho_Chi_Minh)
- **Channel:** chat dự án (`Mục: 1417 · D-1895`)

## Verbatim approval

> duyệt spec 0090 (viết lại từng đoạn bài Writing): Haiku 5.5 chạy chính, Gemini 3.8 Flash dự phòng khi lỗi rõ; lượt thử đầu dùng 10 đoạn đội tự viết; trần 5 lần gọi mỗi đoạn và 8 lần gọi mỗi ngày; chưa chạy migration, chưa bật

## Summary of approved terms

- **Models:** `claude-haiku-5-5` (chính, hạng `fast`), `gemini-3.8-flash` (dự phòng khi lỗi rõ; không gọi sau timeout/rớt kết nối).
- **Lượt thử đầu (`FR-013`):** bộ `10` đoạn đội tự viết (`0` PII).
- **Trần gọi nhà cung cấp (`billable_attempts`):** `5` lần gọi mỗi đoạn và `8` lần gọi mỗi ngày (`Asia/Saigon`).
- **Migration:** chưa chạy; số migration vẫn ghi **`"xin số"`**.
- **Cờ `WRITING_REWRITE_ENABLED`:** chưa bật ở bất kỳ môi trường nào; chạy migration hoặc bật cờ đều cần dòng duyệt riêng của anh Andy.
