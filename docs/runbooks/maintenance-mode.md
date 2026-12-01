# Bật và tắt chế độ bảo trì (`maintenance_mode`)

Spec nguồn: PUBLICSITE-0059 FR-016 (G05-T15). **Tài liệu này chỉ mô tả; bật cờ là quyết định của Andy.**

## Cờ làm gì

- Cờ là một dòng `maintenance_mode` trong bảng `runtime_flags`. Không có dòng, hoặc không đọc được cờ, nghĩa là **tắt**.
- Khi bật: mọi lời gọi **ghi** (POST/PUT/PATCH/DELETE) của học viên tới router trong `_LEARNER_WRITE` (`backend/main.py`) trả 503 `{code: "maintenance"}` kèm `Retry-After: 300`; trang học viên hiện màn bảo trì. Đọc, trang công khai, đăng nhập bằng mã (`/auth/login-code/*`) và endpoint nhân sự (`/admin`, `/api/admin`, `/instructor`, `/api/instructor`) vẫn mở.
- **Chưa chặn bài thi mới.** Các router có bài thi tính giờ (Writing, Reading, Listening, mock, cờ attempt, bài Course có giờ) và các router Speaking (`sessions`, `questions`, `grading`, `pronunciation`, vì một phiên Speaking có thể thuộc một sitting mock) không nằm trong nhóm bị chặn, vì đồng hồ thi chạy theo giờ máy chủ và một 503 khi lưu/nộp làm học viên mất thời gian không lấy lại được. Hệ quả: khi bật cờ, học viên vẫn bắt đầu và làm được bài thi và luyện Speaking; chỉ các thao tác ghi còn lại (từ vựng, ngữ pháp, flashcard, lớp học...) bị chặn. Chặn bài thi **mới** cần kiểm tra ở handler (phân biệt phiên đang thi) và là ticket riêng.

## Trước khi bật

1. **Xem số lượt thi đang mở** (sitting mock chưa nộp hết, attempt Reading/Listening chưa nộp, bài Writing có giờ). Bài thi không bị dừng, nhưng các thao tác ghi khác của cùng học viên (luyện tập, ghi chú) sẽ bị chặn, và bài thi mới vẫn bắt đầu được.
2. Báo học viên trước nếu có thể: màn bảo trì không hứa lưu được gì.

## Bật, tắt, kiểm

- Bật/tắt bằng cách ghi dòng `maintenance_mode` trong `runtime_flags` (cần Andy duyệt trực tiếp; cache cờ làm mới theo TTL của `runtime_flags`).
- Kiểm: một POST của học viên (ví dụ lưu ghi chú) trả 503 `maintenance`; một GET vẫn 200; nộp bài thi đang chạy vẫn 200 (không bị chặn).
- Tắt: xoá dòng hoặc đặt tắt; màn bảo trì biến mất sau khi tải lại ("Thử lại").

## Biết trước

- Reaper nền và việc của quản trị không phải route học viên nên không bị ảnh hưởng.
- Router `course_pronunciation` chưa nằm trong nhóm bị chặn (test hiện khẳng định đúng chuỗi dependency của nó); đó là việc kế tiếp.
- Danh sách router giữ mở và lý do nằm ở `backend/tests/test_maintenance_guard.py::UNGUARDED_REASON`; router học viên mới thêm mà không có lý do thì test đỏ.
