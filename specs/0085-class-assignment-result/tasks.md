# Tasks (rà soát 30/12/2026 — Mục 1351)

Giữ nguyên toàn bộ số task gốc (`T025…T030`), không dùng lại số cho việc khác. Spec đã ở `status: approved` (`approval-decision.md`, 30/12/2026); chưa chạy migration nào.

- [ ] **T025 (G09-T25) Nhóm đã lưu — HOÃN (30/12/2026).**
  - Nhu cầu thật: **chưa có số** (hiện 1 giáo viên, mỗi lớp 1 giáo viên).
  - Migration dự kiến cũ `443`: ghi **`"xin số"`** (không tự chiếm số).
  - Phương án không migration: chọn tay trên `AssignDrawer` (dùng `recipient_scope='subset'` sẵn có) và/hoặc lưu tạm danh sách chọn trên trình duyệt tới khi có nhu cầu đo được.
- [ ] **T026 (G09-T26) Ngăn kéo giao bài dùng chung (`AssignDrawer`); ẩn sổ giao bài ngữ pháp cũ ở Nội dung (phần gỡ sổ giao Writing đã **hoãn**) — PHẦN THIẾU THẬT CHÍNH.**
  - Phạm vi: FR-121, FR-122, FR-123. Dùng `POST /admin/cohorts/{c}/assignments` và `PATCH /admin/cohorts/{c}/assignments/{a}/due` sẵn có.
  - Phụ thuộc: kiểm lại sau khi `712` (`e4977fc97`) và `752` (`b678074d8`) vào staging để nối tuỳ chọn `result_release_mode` đúng khi bài là bài kiểm tra.
- [ ] **T027 (G09-T27) API kết quả bài giao — PHẦN LỚN ĐÃ CÓ Ở `712` (`e4977fc97`), CHỈ CÒN DELTA.**
  - Đã có trên staging: `assignment_tally` (`admin_class_assignments.py:1765`), `_hand_in_status` (`:1613`), `course_attempt_report` (`analytics.py:452`), `course_answer_report` (`analytics.py:100`).
  - Đã có trên `712` (`e4977fc97`, chưa ở staging): `backend/services/course_lesson_report.py`.
  - Còn thiếu (delta, kiểm lại sau khi `712` merge): `review_items` (**hoãn**, `"xin số"`, không tự lấy 444), nhắc bài `remind` (**hoãn**, đối chiếu dùng lại `1346` thay vì thêm bảng mới nếu đủ). Không thêm API đọc trùng với `712`.
- [ ] **T028 (G09-T28) Trang Kết quả một bài giao — PHẦN BÁO CÁO BUỔI ĐÃ CÓ Ở `712` (`e4977fc97`), CHỈ CÒN DELTA.**
  - Đã có trên `712` (`e4977fc97`, chưa ở staging): `admin-class-lesson-report.tsx`, `instructor-lesson-reports.tsx`.
  - Còn thiếu (delta, kiểm lại sau merge `712`): khung 5 khối chung, bảng 5 trạng thái thống nhất; nút lưu câu chữa (**hoãn**, phụ thuộc `review_items`).
- [ ] **T030 (G09-T30) Bảng công bố điểm bài kiểm tra khoá — CÒN THIẾU MÀN HÌNH; MÁY CHỦ ĐÃ CÓ Ở `752` (`0082`).**
  - Backend & migrations `473/522/523/524`: đã có trọn ở nhánh `752` @ `b678074d8d54088acd4d6ea9d4e5ff59de89e1b5` (`COURSETESTRELEASE-0082`, chưa ở staging). Đề xuất **đóng phần backend T030** trong `0085`.
  - Phần giao diện `/admin/classes/[cohortId]/assignments/[assignmentId]/release` (FR-131): chưa có trên `752`, làm ở `0085` sau khi `752` vào staging. Không đóng việc này trước khi có màn hình.
