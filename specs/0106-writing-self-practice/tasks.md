# Tasks

Mỗi nhiệm vụ là một PR nhắm `staging`. PR cài đặt (`K-D20c`) thuộc lớp `high-risk` (`Spec: WRITINGSELF-0106`) và cần Andy duyệt merge/bật cờ riêng theo `D-013` / `D-015`.

- [x] T001 (`K-D20b`) Hoàn thiện `plan.md` sau khi rà soát toàn bộ caller của `writing_assignments`, `_assignment_grading_tier`, và chốt thiết kế hướng (b) (đường tự luyện riêng, không chèn `writing_assignments`, kèm migration `515` cho cột `writing_essays`, bảng `writing_self_practice_sessions` và RPC đếm/hoàn suất ngày `Asia/Saigon`). `owns: specs/0106-writing-self-practice/plan.md, specs/0106-writing-self-practice/tasks.md`
- [ ] T002 (`K-D20c`) Cài đặt backend Writing tự luyện (migration `515`, cờ riêng `WRITING_SELF_PRACTICE_ENABLED` mặc định tắt, kiểm quyền `FR-001`/`FR-003`, giới hạn 3 bài/ngày `Asia/Saigon` chống race & retry `request_id`, cách ly lớp/giáo viên khỏi `instructor_access`/`staff_attention`/`admin_search`, trả `ai_instant`, lọc/nhãn admin, và cập nhật `frontend/types/api.d.ts`). `depends: T001` `owns: backend/**, frontend/types/api.d.ts`
- [ ] T003 (`K-D20c`) Cài đặt giao diện Kho đề ("Viết đề này", chỉ số `N/3` và khóa ở `0/3`), trình soạn đếm lên, danh sách bài đã viết nhãn "Tự luyện", nút "Viết lại bài này" trên phiếu kết quả và màn admin lọc/nhãn tự luyện. `depends: T001` `owns: frontend/**`
- [ ] T004 (`K-D20c`) Bổ sung kiểm thử tự động backend/frontend (bộ chấm giả, xác nhận 0 lời gọi nhà cung cấp AI ở bài thứ 4, race đồng thời còn 1 suất, không làm đổi test bài giao) và kiểm chứng local + CI xanh. `depends: T002, T003`
- [ ] T005 (`K-D20c`) Kiểm toán độc lập Tier 2 Dual Audit, xin Andy duyệt merge/áp migration/bật cờ trên staging và nghiệm thu live trên staging (3 bài thành công, bài 4 bị chặn, "Viết lại bài này" mở đúng đề). `depends: T004`
