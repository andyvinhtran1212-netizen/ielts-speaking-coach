---
id: CONTENTVERSIONS-0109
title: Exam content versioning, history archive, and in-place change log for Reading and Listening
status: draft
risk: high
owner: product
---

# Spec · Thay đề Reading/Listening tự cất bản cũ, có lịch sử và nhật ký sửa tại chỗ (`Mục 727 · D-863, D-873`) `[CHỜ XƯỞNG SOÁT & ANDY DUYỆT]`

Nguồn: `AVER-TIEN-DO/muc-cho-antigravity/727.md` (`CONTENT-VERSIONS-1`, `D-863`, `D-873`, `D-895`). **Spec đi bằng một PR riêng** nền `staging` (chỉ `specs/`, có `approval-decision.md` chép nguyên dòng anh Andy và `status: approved`), vào `staging` **trước** PR V1. PR V1 chỉ chứa **migration `521`**, tệp hoàn lại và test Postgres; **không** tự áp migration khi merge — staging và production mỗi nơi cần một dòng duyệt riêng của anh Andy (duyệt spec không phải duyệt áp migration).

## Problem

1. **Reading nhập cùng mã ghi đè tại chỗ:** câu hỏi cũ bị xoá, ảnh hưởng các bài học viên đã nộp khi mở lại bản chữa bài.
2. **Listening phải tự cất bản cũ rồi nhập lại:** không có liên kết phiên bản giữa bản cũ và bản mới.
3. **Không có chỗ xem lại lịch sử phiên bản hoặc nhật ký sửa tại chỗ:** cả Reading lẫn Listening thiếu bảng lịch sử (`content_versions`) và nhật ký trước khi sửa (`content_change_log`).

## Scope

- Chỉ áp dụng cho **Reading** và **Listening** (Speaking và Writing thuộc phiếu sau; bảng `content_versions.kind` mở sẵn `speaking_topic` và `writing_prompt` để không cần migration thứ hai). **Ngoại lệ đề Listening thuộc gói nội dung (`content_package_id`):** hàm thay đề từ chối (`409`, nói rõ đề thuộc gói) và phần điền dữ liệu cũ trong migration `521` cũng bỏ qua vì migration `295` cấm đổi mã.
- Schema `content_versions` (`kind`, `entity_id`, `family_id`, `version_no`, `role` trong `current | old | exam_copy`, `replaced_by`, `reason`, `actor_id`, `created_at`) và `content_change_log` (`before` JSONB, trường đã đổi, người sửa, thời điểm).
- RPC giao dịch `fn_replace_content_version(...)` (thay đề và dùng lại bản cũ) và lọc bản hiện hành trong `fn_admin_exam_content_page_ids` (và `list_exam_content` ở V3).
- Chia 3 PR theo `727.md`: **V1** (migration `521`, rollback, test PG), **V2** (đường nhập/thay Reading & Listening gọi RPC), **V3** (thẻ Lịch sử, lọc danh sách gồm `list_exam_content`).
- Liên hệ `CONTENTCODES-0107`: `family_id` là khoá họ để `canonical_code` gắn vào (đính chính cho `0107`: ở nhóm Cambridge, bản hiện hành là bản đã sửa, bản gốc `ILR-*` là lịch sử).

## Requirements

- **FR-001:** **Thay đề (Luật 1):** Khi thay câu hỏi, đáp án, bài đọc, lời thoại hoặc audio của một đề đã đăng, từng giao, từng vào kỳ thi hoặc đã có lượt làm, hệ thống tạo dòng mới và cất bản cũ sang `archived` (`role = 'old'`). **Đề không còn đăng (`draft` hoặc `archived`) thì không thay được, trả `409` (`old_not_published`) và nói phải đăng lại trước.** Đề nháp chưa ai dùng được ghi đè tại chỗ và vẫn chép bản trước vào `content_change_log` bằng một lệnh riêng trước khi ghi đè (không cùng giao dịch).
- **FR-002:** **Sửa nhỏ tại chỗ (Luật 2):** Sửa tại chỗ cho đề đã dùng chỉ nhận: **Reading** (`answer`, `explanation`, `payload.solution`) và **Listening** (`payload`). Lỗi chữ trong câu hỏi, bài đọc hoặc tiêu đề của Reading **không** đi đường sửa tại chỗ này; V2 xử lý các thay đổi đó thành **bản mới** (đi đường thay đề FR-001) để không ai tưởng sửa một chữ là tại chỗ. Với đề nháp, bản trước được chép vào `content_change_log` bằng một lệnh riêng trước khi ghi đè (không cùng giao dịch). Đổi đáp án không được coi là sửa nhỏ, trừ ngoại lệ ở FR-003.
- **FR-003:** **Sửa đáp án sai tại chỗ (Luật 2a):** Khi tệp nhập chỉ khác ở đáp án, đáp án thay thế hoặc luật chấp nhận (câu hỏi, bài đọc, lời thoại, audio y hệt; Reading cho phép `payload.solution` theo `D-895`), hệ thống sửa tại chỗ ngay cả khi đề đang có bài giao mở (không bị FR-004 chặn) và chép bản trước vào `content_change_log` trong cùng giao dịch. Chép lỗi thì không sửa; bài đã nộp không tự chấm lại.
- **FR-004:** **Chặn thay khi còn vướng (Luật 3):** Nếu bản cũ còn bài giao mở, kỳ thi chưa xong hoặc lượt làm dở, không được thay ngay (`409`); bản mới lưu ở dạng nháp và màn hình nêu rõ lý do đang vướng. Sử dụng khoá sẵn có của migration `306`.
- **FR-005:** **Một bản hiện hành duy nhất (Luật 4):** Mỗi `family_id` có tối đa một dòng `role = 'current'`; cơ sở dữ liệu chặn bản thứ hai bằng unique partial index.
- **FR-006:** **Kế thừa phạm vi và bảo vệ mật khẩu/liên kết chia sẻ (Luật 5):** Bản mới nhận cấp khoá, lớp được gắn và mức mở của bản cũ. Mật khẩu và link chia sẻ không tự chuyển mà phải hỏi admin.
- **FR-007:** **Lời giải web không tự chuyển (Luật 6):** Màn thay đề cảnh báo trước `"bản mới chưa có lời giải"`, và mức hiện lời giải của bản mới để tắt cho tới khi gắn xong.
- **FR-008:** **Giữ nguyên liên kết cũ và bài đã nộp (Luật 7):** Bài giao và kỳ thi đã tạo vẫn trỏ bản cũ. Bài đã nộp không chuyển sang bản mới và không bị chấm lại.
- **FR-009:** **Đổi mã `-V<n>` và giữ góp ý theo đúng bản (cả Reading và Listening):** Khi thay đề hoặc dùng lại bản cũ, mã `test_id` / slug của bản cũ đổi sang `<mã>-V<n>` (đổi sau khi bản cũ đã cất và không còn vướng để không làm trigger `306` tăng nhầm `mock_content_revision`) và `user_feedback` của kỹ năng đó được đổi mã trong cùng giao dịch để góp ý cũ đi theo đúng bản. **Đề Listening thuộc gói nội dung (`content_package_id`) bị từ chối với `409` (nói rõ đề thuộc gói)** và bước điền dữ liệu cũ trong migration `521` cũng bỏ qua vì migration `295` cấm đổi mã.
- **FR-010:** **Tính nguyên tử và cạnh tranh ghi (`409`):** Toàn bộ thao tác thay đề hoặc dùng lại bản cũ chạy trong một giao dịch qua `fn_replace_content_version(...)` (lỗi giữa chừng không để lại bản mới mồ côi, bản cũ vẫn đang đăng). Hai người cùng bấm thay: một thành công, một nhận `409`. Nhập lại mã của một bản đã cất: `409` nêu rõ bản thay (hành vi đã có từ mục `730`, V2 giữ nguyên).
- **FR-011:** **Dùng lại bản cũ:** Đổi chỗ mã UNIQUE trong một giao dịch (bản hiện tại sang mã tạm → bản cũ nhận mã chính → bản hiện tại nhận `-V<số của nó>`, `version_no` gắn cố định với dòng, slug và góp ý đổi theo cùng thứ tự), không mất bản nào.
- **FR-012:** **Phân quyền và không lộ `before`:** Vai `anon` và `authenticated` không đọc được `content_versions` hay `content_change_log` (chỉ service role đọc/ghi qua RPC). API học viên và danh sách admin không bao giờ trả trường `before`.
- **FR-013:** **Lọc danh sách và tương thích ngược:** Danh sách học viên, danh sách admin, bộ chọn đề (`fn_admin_exam_content_page_ids` và `list_exam_content` ở V3) chỉ trả `role = 'current'`, loại `old` và `exam_copy`; đề chưa có dòng trong `content_versions` vẫn được coi là hiện hành để không biến mất.

## Acceptance scenarios

- **Thay đề có bài nộp:** Thay đề Reading có 3 bài nộp → 3 bài mở ra y hệt trước (so JSON chữa bài), danh sách chỉ còn bản mới, thẻ Lịch sử có 2 bản.
- **Cạnh tranh đồng thời & vướng kỳ thi:** Hai admin cùng bấm thay → một thành công, một nhận `409`. Đề đang trong kỳ thi chưa xong → `409`, không dòng nào đổi. RPC lỗi giữa chừng → không có bản mới mồ côi, bản cũ vẫn đang đăng.
- **Dùng lại bản cũ & góp ý:** Dùng lại bản cũ → bản hiện tại vào lịch sử, không mất bản nào. Góp ý câu 12 của bản cũ vẫn thuộc bản cũ (bản mới có 0 góp ý) cho cả Reading và Listening; dùng lại bản cũ thì góp ý đi theo đúng bản.
- **Sửa đáp án sai (Luật 2a):** Đề đang có bài giao mở, nhập lại tệp chỉ khác một đáp án → sửa được, `content_change_log` lưu đáp án trước; cùng tệp mà khác thêm một câu hỏi → `409`.
- **Mã đã cất & phân quyền:** Nhập lại mã của một bản đã cất → `409`, nói rõ bản thay. Vai `anon`, `authenticated` không đọc được hai bảng mới; API học viên và danh sách admin không bao giờ trả `before`.

## Success criteria

- Toàn bộ điều kiện `"Xong khi"` trong `727.md` đạt xanh (PG17 trên CI cho V1; kiểm hành vi & Thanh tra trên staging cho V2/V3).
- Không có migration nào tự áp khi merge; mỗi môi trường staging/production có dòng duyệt riêng của anh Andy.
- Kiểm tra rõ trước V2 xem chấm và chữa bài Reading có nơi nào tra đề theo `test_id` dạng chữ thay vì UUID hay không.

## Non-goals

- Không triển khai giao diện thay đề/lịch sử cho Speaking và Writing trong phạm vi spec này.
- Không tự chấm lại bài đã nộp khi sửa đáp án hoặc thay đề.
- Không tự sao chép lời giải web, mật khẩu hoặc liên kết chia sẻ sang bản mới.
- Không tự áp migration `521` lên staging hay production khi merge PR.
- Không thay đổi hay suy đoán lại dữ liệu cũ mơ hồ trong bước backfill (mơ hồ thì bỏ ngoài và in danh sách).
