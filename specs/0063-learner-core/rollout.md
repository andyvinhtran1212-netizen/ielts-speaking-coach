# Rollout and rollback

## Preconditions

- Spec `approved` trên `staging` (anh Andy duyệt, `approval-decision.md`).
- Số migration trong dải 420–439 chưa bị file hay PR khác dùng; dòng `register.tsv` thêm cùng PR T13.
- Cờ mặc định tắt: `runtime_flags('learner_v2')` và `runtime_flags('learner_v2_all')` tắt; không người nào có `feature_flags.learner_v2 = true`.
- Khung `LearnerShell` của G03 đã ở staging (#2445).

## Staging

- Thứ tự: migration `today_seen_at` (runner có khoá advisory, anh Andy gõ duyệt cho lần áp; đọc lại cột bằng `information_schema.columns`) → PR T13 → PR T05 → PR T14. Mỗi PR chờ CI tích hợp và Staging E2E xanh đúng SHA.
- Sau T05 + T14: bật `runtime_flags('learner_v2')` trên staging (ghi trong PR ai bật, lúc nào), bật cờ lẻ cho tài khoản QA bằng endpoint admin; chạy kịch bản 1–6 ở `verification.md`; ảnh 1280px và 390px; tắt khẩn và chụp lại giao diện cũ.
- Không bật cờ cho tài khoản học viên thật trên staging.
- Bản sửa đổi 1 (không migration): PR T15 sau T05, T13; PR T16 sau T05, T13 và LEARNERNAV-0062 T12a. Mỗi PR đổi registry sang `live` cùng commit với trang, nên thanh 5 mục của mọi người trỏ tới `/course`, `/practice` ngay khi merge; người tắt cờ được thay URL về trang tạm như hôm nay. Chạy kịch bản 7–9 ở `verification.md` với tài khoản QA.
- Bản sửa đổi 2 (không migration): PR T17 sau T05; PR T26 (high-risk auth) cuối cùng, sau T13, T14, T17, backend trước frontend trong cùng PR là an toàn vì frontend đọc mềm `learner_v2_enabled`. Sau T26: tạo tài khoản QA mới bằng mã email (chưa kích hoạt), bật cờ lẻ cho đúng tài khoản đó, chạy kịch bản 10–12; tắt cờ và kiểm tài khoản đó về `/login`. Báo G05 gỡ cờ tạm `AVER_HOME_OPEN_TO_INACTIVE` chỉ khi `learner_v2_all` được bật (quyết định riêng của anh Andy).
- Bản sửa đổi 3 (không migration): PR T30a sau Đợt 8 và T15; PR T30b sau T30a. Chạy kịch bản 13 ở `verification.md` bằng lớp thử, không trên lớp thật.
- Bản sửa đổi 4 (có migration): trước khi áp migration T31 trên staging, chạy truy vấn chỉ đọc đếm dòng `flag` trùng (anh Andy gõ duyệt); 0 thì áp migration bằng runner có khoá advisory (anh gõ duyệt), rồi merge PR T31; khác 0 thì dừng theo câu hỏi mở 14. Production: cùng thứ tự trong cửa sổ promote, đếm lại ngay trước khi áp.
- Bản sửa đổi 5 (không migration): PR T25 sau T16; chạy kịch bản 15 ở `verification.md`.
- Bản sửa đổi 6 (không migration): PR T30c sau T30a; chạy kịch bản 16 ở `verification.md`.
- Đề khởi đầu (FR-126, PR T25s sau T25 và T30b, không migration, cần mig 440 đã áp): tới khi có thẻ "Đề khởi đầu" trên trang Cài đặt admin, đặt đề bằng API, mỗi lần ghi cần anh Andy gõ duyệt:
  1. Chọn đề: Reading/Listening lấy `id` (UUID) của đề đang ở thư viện tự luyện công khai; Speaking lấy `id` của chủ đề đang bật trong ngân hàng chủ đề. Writing chưa đặt được (`starter_unsupported`).
  2. `PATCH /admin/settings/learner-starters` bằng phiên admin (AAL2), thân `{"changes": [{"skill": "reading", "value": {"test_uuid": "<uuid>"}}], "reason": "<lý do>"}`; Speaking dùng `{"topic_id": "<uuid>"}`, bỏ đề dùng `"value": null`. Chỉ các kỹ năng gửi lên bị đổi.
  3. Đọc lại: `GET /admin/settings/learner-starters` phải trả `available: true` và đúng tiêu đề; `GET /admin/settings/log?section=starters` có một dòng mới với lý do.
  4. Bằng tài khoản QA chưa làm bài kỹ năng đó (cờ `learner_v2` bật lẻ): mở trang kỹ năng, thấy khối "Bắt đầu với một bài"; bấm "Bắt đầu" mở đúng đề (Speaking tạo phiên rồi vào `/practice/session`).

## Production

- Chỉ qua PR promote `staging → main`; migration production áp trước mã phụ thuộc, qua runner có khoá advisory, sau khi anh Andy gõ duyệt cho đúng lần áp.
- Lên production với mọi cờ tắt: không ai thấy đổi gì. Bật `learner_v2` trên production (dù lẻ) là quyết định riêng của anh Andy, không nằm trong spec này.

## Rollback and repair

- Giao diện: tắt `runtime_flags('learner_v2')` (và `learner_v2_all` nếu đã bật) — hiệu lực khi tải lại sau bộ đệm 15 giây, cây cũ không đổi nên an toàn. 15 giây là khi kho dữ liệu khoẻ; kho đang đọc hỏng thì tắt bằng SQL có thể mất tới 10 phút, vì máy chủ dùng giá trị đọc được lần cuối (FR-093).
- API: revert PR T13; route mới không có người gọi nào ngoài cây mới (cây mới ẩn khi cờ tắt).
- Cờ: revert PR T05; frontend đọc mềm nên thiếu trường = false.
- Lộ trình, Luyện tập, Thi thử (bản sửa đổi 1): tắt `runtime_flags('learner_v2')` đưa người bật lẻ về trang tạm; revert PR T15/T16 đưa registry về `planned` và thanh 5 mục về `NAV_PLAN.today`. Hai API mới chỉ đọc, không dữ liệu nào phải sửa.
- Tài khoản chưa kích hoạt (bản sửa đổi 2): tắt `runtime_flags('learner_v2')`: sau bộ đệm cờ 15 giây, lần tải trang kế tiếp của tài khoản chưa kích hoạt (tab của họ không có dấu đã kích hoạt nên lần tải nào cũng hỏi `check-active`) đưa họ về `/login` như hôm nay; 15 giây là khi kho dữ liệu khoẻ, kho đang đọc hỏng thì tắt bằng SQL có thể mất tới 10 phút (FR-093); trang đang mở không bị đẩy ra giữa chừng, còn hai route miễn trả 403 như cổng ngay khi máy chủ đọc thấy cờ tắt (handler đọc cờ); revert PR T26 bỏ hai dòng miễn cổng và quyết định `inactive_open` cùng lúc. `PATCH /auth/profile` còn tắt được riêng bằng cờ `profile_update` hiện có.
- Đề khởi đầu (FR-126): gỡ một đề bằng `PATCH` với `"value": null` (có lý do, có nhật ký); khối ẩn ngay khi đề đóng hoặc bị gỡ (bộ đệm 60 giây). Revert PR T25s: khoá `learner_starters` còn trong `admin_settings` nhưng không ai đọc.
- Buổi học (bản sửa đổi 6): tắt cờ về `/my-class`; revert PR T30c bỏ thẻ và trường `lesson_id` (chỉ thêm, không ai khác đọc).
- Hub kỹ năng (bản sửa đổi 5): tắt cờ về bốn trang cũ (`/reading` về chuyển sang `/reading/vocab`); revert PR T25 đưa `/reading` về `redirect()` phía máy chủ như cũ.
- Xem lại bài (bản sửa đổi 4): tắt cờ về workspace cũ; revert PR T31 bỏ route ghi chú và 409 (frontend cũ không gọi). Hai chỉ mục giữ lại vô hại; bỏ bằng file rollback khi cần. Bảng `review_notes` giữ khi revert mã; chỉ xoá khi anh duyệt.
- Bài được giao (bản sửa đổi 3): tắt cờ về `MyClassWorkspace`; revert T30b gỡ route tự luyện (nút ẩn vì `self_practice_available` không còn được dùng), lượt tự luyện đã làm giữ nguyên như mọi bài tự luyện.
- Migration: cột nullable, mã cũ không đọc; giữ cột khi revert mã. Chỉ chạy `rollback/<số>_users_today_seen_at.sql` khi anh Andy duyệt, vì mất mốc "lần vào trước" (hệ quả duy nhất: lần sau "Vừa có kết quả" tính lại từ 7 ngày).

## Observability

- Log mỗi lần gọi `/api/student/today`: thời gian từng phần, tên phần lỗi trong `degraded`, không ghi tên, email, nội dung bài. Đếm tỉ lệ phản hồi có `degraded` không rỗng; > 5% trong một giờ trên staging → dừng bật thêm người.
- Log `POST /api/student/today/seen` thất bại (mức warning, có `user_id` băm hoặc id nội bộ, không email).
- Bật/tắt cờ lẻ ghi log admin như `vocab-flag` hiện có.
- (Bản sửa đổi 1) Log `/api/student/course`, `/api/student/tests` như `/api/student/today`: thời gian từng phần, tên phần trong `degraded`, không tên, email, nội dung bài; cùng ngưỡng 5% dừng bật thêm người.
- (Bản sửa đổi 2) Đếm lời gọi đã miễn cổng của tài khoản chưa kích hoạt tới `/api/student/today` và `PATCH /auth/profile` (theo id nội bộ, không email); bất kỳ 2xx nào của tài khoản chưa kích hoạt ở route học viên khác là sự cố, dừng và revert T26.
