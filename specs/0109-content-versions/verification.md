# Verification — `CONTENTVERSIONS-0109` (`Mục 727 · D-863, D-873`)

## Requirement coverage

| Requirement | Evidence | Result |
|---|---|---|
| FR-001 | Thay đề Reading có 3 bài nộp: 3 bài mở ra y hệt trước (so JSON chữa bài), danh sách chỉ có bản mới, thẻ Lịch sử có 2 bản | PENDING |
| FR-002 | Sửa nhỏ (chữ, lời giải, nhãn) sửa tại chỗ và chép `before` vào `content_change_log` | PENDING |
| FR-003 | Đề đang có bài giao mở, nhập tệp chỉ khác một đáp án: sửa được và lưu `before`; cùng tệp nhưng khác thêm một câu hỏi: `409`. Phần PG V1: `backend/tests/test_migration_521_content_versions.py` (chờ CI PG17 xanh) | PENDING |
| FR-004 | Đề đang trong kỳ thi chưa xong: `409`, không dòng nào đổi | PENDING |
| FR-005 | Cơ sở dữ liệu chặn bản thứ hai có `role = 'current'` cùng `family_id`. Phần PG V1: `backend/tests/test_migration_521_content_versions.py` (chờ CI PG17 xanh) | PENDING |
| FR-006 | Bản mới nhận cấp khoá, lớp gắn, mức mở của bản cũ; mật khẩu và link chia sẻ không tự chuyển | PENDING |
| FR-007 | Màn thay đề báo trước `"bản mới chưa có lời giải"` và để tắt mức hiện lời giải của bản mới | PENDING |
| FR-008 | Bài giao/kỳ thi đã tạo vẫn trỏ bản cũ; bài đã nộp không chuyển và không chấm lại. Phần PG V1: `backend/tests/test_migration_521_content_versions.py` (chờ CI PG17 xanh) | PENDING |
| FR-009 | Góp ý câu 12 của bản cũ vẫn thuộc bản cũ sau khi thay (bản mới 0 góp ý), cả Reading và Listening; dùng lại bản cũ thì góp ý đi theo đúng bản; đề Listening thuộc `content_package_id` trả `409`. Phần PG V1: `backend/tests/test_migration_521_content_versions.py` (chờ CI PG17 xanh) | PENDING |
| FR-010 | Hai người cùng bấm thay: 1 thành công, 1 nhận `409`; RPC lỗi giữa chừng không để bản mới mồ côi; nhập lại mã bản đã cất trả `409` nói rõ bản thay. Phần PG V1: `backend/tests/test_migration_521_content_versions.py` (chờ CI PG17 xanh) | PENDING |
| FR-011 | Dùng lại bản cũ: bản hiện tại vào lịch sử, không mất bản nào, `version_no` giữ nguyên. Phần PG V1: `backend/tests/test_migration_521_content_versions.py` (chờ CI PG17 xanh) | PENDING |
| FR-012 | Vai `anon`, `authenticated` không đọc được hai bảng mới; API học viên và danh sách admin không trả `before`. Phần PG V1: `backend/tests/test_migration_521_content_versions.py` (chờ CI PG17 xanh) | PENDING |
| FR-013 | `fn_admin_exam_content_page_ids` có hiệu lực ngay khi áp `521` (V1); `list_exam_content` (V3) và các danh sách bỏ `old`/`exam_copy`, giữ đề chưa có dòng `content_versions` (cả Reading và Listening). Phần PG V1: `backend/tests/test_migration_521_content_versions.py` (chờ CI PG17 xanh) | PENDING |

> **Lưu ý kiểm thử V1:** Sandbox chặn `initdb` Postgres (`shmget EPERM`), các ca Postgres thật của `test_migration_521_content_versions.py` bắt buộc chạy xanh trên CI PG17 trước khi xin duyệt áp staging.
