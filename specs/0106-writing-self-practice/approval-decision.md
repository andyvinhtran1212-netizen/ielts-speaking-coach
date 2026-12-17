# Quyết định duyệt WRITINGSELF-0106 (`D-020`)

Ngày 03/12/2026, Andy duyệt hướng và spec nháp Writing tự luyện tại phiên brainstorm (`D-020`, `02-DECISIONS.md` mục `D-020`, `03-BACKLOG.md` mục 7):

- **Trạng thái nguồn trong kho tiến độ (`brainstorm/2026-12-03-spec-nhap-writing-tu-luyen.md`):**
  > `status: approved (Andy duyệt 03/12/2026 tại phiên brainstorm; chép nguyên trạng thái này vào approval-decision.md khi đưa vào repo)`
  > `# Spec · Writing tự luyện (D-020) [ĐÃ DUYỆT · Andy 03/12/2026]`
- **5 điểm Andy chốt ngày 03/12/2026 (bảng quyết định `D-020`):**
  1. Người chỉ có bài Writing được giao, mã không mang quyền Writing: **không** được tự luyện (`FR-001`).
  2. Mã cũ khi đo lượt bật: vẫn miễn phí như bài giao; giới hạn **3 bài mỗi ngày** mỗi học viên là chốt chi phí (`FR-010`).
  3. Admin và giáo viên thử nghiệm cũng bị giới hạn 3 bài mỗi ngày; không có ngoại lệ (`FR-007`).
  4. Một cờ bật/tắt riêng cho tự luyện, mặc định tắt ở mọi môi trường, tách khỏi `WRITING_PROMPT_BANK_ENABLED` (`FR-002`).
  5. Đồng hồ đếm lên, không tự nộp khi hết giờ (`FR-005`).

## Phạm vi phê duyệt

- PR này (`docs/d020-writing-self-practice-spec`, `K-D20a`) **chỉ chứa tài liệu spec `WRITINGSELF-0106`**, giữ nguyên nội dung đã được Andy duyệt để làm nền cho bước tiếp theo (`plan.md` chi tiết ở `K-D20b` và PR mã ở `K-D20c`).
- Không áp migration, không bật `WRITING_PROMPT_BANK_ENABLED` hay cờ tự luyện, không gọi AI chấm bài; mọi PR cài đặt tiếp theo có `risk: high` (vùng Red Zone `D-013`/`D-015`) vẫn cần Andy duyệt riêng trước khi merge/bật cờ.
