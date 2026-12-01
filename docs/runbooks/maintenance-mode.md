# Bật và tắt chế độ bảo trì (`maintenance_mode`)

Spec nguồn: PUBLICSITE-0059 FR-016 (G05-T15). **Tài liệu này chỉ mô tả; bật cờ là quyết định của Andy.**

## Cờ làm gì

- Cờ là một dòng `maintenance_mode` trong bảng `runtime_flags`. Không có dòng, hoặc không đọc được cờ, nghĩa là **tắt**.
- Khi bật: mọi lời gọi **ghi** (POST/PUT/PATCH/DELETE) của học viên tới router trong `_LEARNER_WRITE` (`backend/main.py`) trả 503 `{code: "maintenance"}` kèm `Retry-After: 300`; trang học viên hiện màn bảo trì. Đọc, trang công khai, đăng nhập bằng mã (`/auth/login-code/*`) và endpoint nhân sự (`/admin`, `/api/admin`, `/instructor`, `/api/instructor`) vẫn mở.
- Bài thi đang chạy **không bị dừng**: lưu và nộp trên sitting hoặc attempt đã có (`/api/mock-exams/sittings/`, `/api/reading/test/attempts/`, `/api/listening/tests/attempts/`) vẫn hoạt động, vì đồng hồ thi chạy theo giờ máy chủ. Chỉ **bắt đầu** bài thi mới bị từ chối.

## Trước khi bật

1. **Xem số lượt thi đang mở** (sitting mock chưa nộp hết, attempt Reading/Listening chưa nộp). Bật khi còn nhiều lượt đang thi vẫn an toàn cho bài đang làm, nhưng học viên không bắt đầu được bài mới và các thao tác ghi khác (luyện tập, lưu nháp) sẽ bị chặn.
2. Báo học viên trước nếu có thể: màn bảo trì không hứa lưu được gì.

## Bật, tắt, kiểm

- Bật/tắt bằng cách ghi dòng `maintenance_mode` trong `runtime_flags` (cần Andy duyệt trực tiếp; cache cờ làm mới theo TTL của `runtime_flags`).
- Kiểm: một POST của học viên (ví dụ lưu ghi chú) trả 503 `maintenance`; một GET vẫn 200; nộp bài thi đang chạy vẫn 200.
- Tắt: xoá dòng hoặc đặt tắt; màn bảo trì biến mất sau khi tải lại ("Thử lại").

## Biết trước

- Reaper nền và việc của quản trị không phải route học viên nên không bị ảnh hưởng.
- Router `course_pronunciation` chưa nằm trong nhóm bị chặn (test hiện khẳng định đúng chuỗi dependency của nó); đó là việc kế tiếp.
- Danh sách router giữ mở và lý do nằm ở `backend/tests/test_maintenance_guard.py::UNGUARDED_REASON`; router học viên mới thêm mà không có lý do thì test đỏ.
