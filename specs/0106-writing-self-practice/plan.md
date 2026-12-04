# Implementation plan

> **Trạng thái bước hiện tại (`K-D20a`):** PR 1 chỉ đưa spec đã duyệt (`spec.md` + khung hồ sơ tối thiểu) vào `staging`. Lựa chọn kiến trúc chi tiết (hướng `(a)` dùng dòng `writing_assignments` riêng cho tự luyện vs hướng `(b)` đường nộp riêng không có bài giao) và danh sách đầy đủ nơi đọc bảng `writing_assignments` sẽ được chốt ở PR kế tiếp (`K-D20b`).

## Architecture impact

- **Backend:** Đường nộp mới tách khỏi bài giao lớp học trên `backend/routers/writing_student.py` (cạnh `/my-assignments/{id}/submit`), giữ lượt qua `reserve_writing_credit` (`backend/services/essay_service.py`), tính ngày theo `Asia/Saigon` (`backend/services/trial_service.py`), kiểm quyền hẹp theo mã Writing (`FR-001`), và gắn cờ bật/tắt riêng tách khỏi `WRITING_PROMPT_BANK_ENABLED`.
- **Frontend:** Kho đề Kho Writing (`/writing/prompt-bank` và `GET /api/writing/prompt-bank`), trình soạn Writing (đồng hồ đếm lên, không tự nộp), danh sách bài đã viết nhãn "Tự luyện", phiếu kết quả `/writing/result` nút "Viết lại bài này", và bộ lọc/nhãn quản trị bài Writing.

## Data and contracts

- Đảm bảo giới hạn tối đa 3 bài tự luyện mỗi ngày (theo giờ Việt Nam) an toàn đồng thời (hai request song song khi còn 1 suất chỉ nhận đúng 1 bài), idempotent theo `request_id`, không tính bài lỗi hẳn khi hết retry, và không lọt bài tự luyện vào truy vấn bài giao/hàng duyệt giáo viên/báo cáo lớp.
- Khả năng cần migration (cột/bảng đánh dấu tự luyện và đếm suất ngày) sẽ được xác định và trình duyệt riêng trong `K-D20b` + quy trình staging-first (`D-013`).

## UI and interaction

- Xem bảng chi tiết các bề mặt và trạng thái tại `ui-states.md` (gồm trạng thái đủ điều kiện / không đủ điều kiện `FR-001`, còn `N/3` suất vs hết `3/3` suất kèm mốc `00:00`, bài dở dang `FR-016`, cờ tắt `FR-002`, đề bị gỡ/chuyển `exam_only` giữa chừng).

## Work decomposition

- Giai đoạn 1 (`K-D20a`, PR hiện tại): Đưa spec đã duyệt vào `specs/0106-writing-self-practice/`.
- Giai đoạn 2 (`K-D20b`): Rà soát toàn bộ nơi đọc `writing_assignments` và hoàn thiện `plan.md`, hợp đồng API/schema và quyết định chọn hướng `(a)` hoặc `(b)`.
- Giai đoạn 3 (`K-D20c`, `high-risk`, Andy duyệt merge riêng per `D-013`/`D-015`): Cài đặt backend + migration (nếu có) + frontend + test giả lập 0 lời gọi AI cho bài thứ 4.

## Rollout and rollback

- Xem `rollout.md`: cờ tự luyện mặc định tắt ở mọi môi trường; phải kiểm trên staging bằng tài khoản thử nộp 3 bài, bài 4 bị chặn, và "Viết lại bài này" mở đúng đề trước khi Andy quyết định bật.

## Verification strategy

- Kiểm tự động backend & frontend (dùng bộ chấm giả, không gọi AI trả phí), gồm đếm 0 lời gọi AI cho bài thứ 4, race 2 request còn 1 suất, `request_id` idempotency, cách ly hàng duyệt giáo viên/báo cáo lớp, và kiểm tra không đổi hành vi mọi test bài giao hiện có khi bật cờ.
