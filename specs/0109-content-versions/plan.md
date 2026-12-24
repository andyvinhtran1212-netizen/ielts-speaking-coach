# Implementation Plan — `CONTENTVERSIONS-0109` (`Mục 727 · D-863, D-873`)

## Architecture impact

- **V1 (migration `521`, 0 mã runtime):** thêm 2 bảng (`content_versions`, `content_change_log`), RPC `fn_replace_content_version(...)` và cập nhật hàm trang `fn_admin_exam_content_page_ids`. **Áp `521` là chạy luôn phần điền dữ liệu cũ** (khối `6a, 6b, 6c`): đổi mã các đề Listening đã cất đang trùng mã sang `-V<n>`, đổi mã góp ý theo lượt làm, và ẩn bản cũ, bản chép cho kỳ thi khỏi kho đề của admin (bỏ qua đề Listening thuộc `content_package_id`). Không đụng router hay giao diện hiện hành.
- **V2 (sau khi V1 áp staging):** đường nhập/thay Reading và Listening gọi RPC thay cho ghi đè; giữ nguyên hành vi `409` của mục `730`.
- **V3 (sau V2):** thêm thẻ Lịch sử chỉ đọc + nút `"Dùng lại bản này"` và lọc `old`/`exam_copy` ở `list_exam_content` (`backend/services/exam_content_service.py:346`).

## Data and contracts

- `content_versions`: `kind` (`reading_test | listening_test | speaking_topic | writing_prompt`), `entity_id`, `family_id`, `version_no` (cố định theo dòng), `role` (`current | old | exam_copy`), `replaced_by`, `reason`, `actor_id`, `created_at`. Unique partial index chặn bản `current` thứ hai cùng `family_id`.
- `content_change_log`: `before` JSONB (chỉ service role đọc, API không bao giờ trả), trường đã đổi, người sửa, thời điểm.
- Dùng khoá hiện có của migration `306`; không vòng qua trigger `306`.
- Đổi mã `test_id` / slug / `user_feedback` sang `-V<n>` chỉ chạy sau khi bản cũ đã cất và hết vướng.

## Rollout and rollback

- V1 merge mã **không tự áp** migration `521`; staging và production mỗi nơi cần dòng duyệt riêng của anh Andy.
- V2 chỉ merge sau khi V1 đã áp trên staging; V3 sau V2.
- Hoàn tác V1 dùng `backend/migrations/rollback/521_content_versions.sql` (chỉ dựng lại hàm trang và bỏ hai bảng, ba hàm). **Mã và góp ý đã đổi KHÔNG tự trở lại** — trước khi áp phải lưu danh sách `(id, mã cũ)` của đề và góp ý sẽ đổi ra tệp ngoài repo. **Chỉ dùng tệp hoàn lại khi V2 chưa lên môi trường đó**; sau V2 phải lùi mã V2 trước và không bỏ hai bảng khi chưa sao lưu.

## Verification strategy

- **V1:** chạy `backend/tests/test_migration_521_content_versions.py` trên Postgres thật (CI PG17), kiểm tra `validate_specs.py` và `git diff --check`.
- **V2 / V3:** kiểm chứng hành vi cả Reading và Listening (thay đề, sửa đáp án sai khi có bài giao mở, `409` cạnh tranh, giữ góp ý theo đúng bản, lọc `list_exam_content`), cộng Thanh tra kiểm tay trên staging bằng đề giả.
