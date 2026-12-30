# Rollout and Rollback — `CONTENTVERSIONS-0109` (`Mục 727 · D-863, D-873`)

## Preconditions

- Spec `CONTENTVERSIONS-0109` phải được Xưởng soát và anh Andy duyệt chính thức trước khi mở PR V1 chính thức (`Change class: high-risk`).
- Migration `521` (`backend/migrations/521_content_versions.sql`) **không** tự áp khi merge; staging và production mỗi nơi bắt buộc có một dòng duyệt riêng của anh Andy.
- Kiểm tra danh sách số migration trong `backend/migrations/register.tsv` và test Postgres thật trên CI PG17 trước khi xin duyệt áp staging.

## Staging

- **Bước 1 — PR Spec riêng (nền `staging`, chỉ `specs/`):** đưa spec `CONTENTVERSIONS-0109` (`status: approved` + `approval-decision.md` chép nguyên dòng anh Andy duyệt) vào `staging` **trước** PR V1. Duyệt spec không phải duyệt áp migration.
- **Bước 2 — PR V1 (migration `521`, rollback, test PG):** chạy đủ test Postgres thật trên CI PG17 → merge mã (**không tự áp migration `521`**).
- **Bước 3 — Áp migration `521` lên staging (dòng duyệt riêng của anh Andy):** chạy câu đếm trước và lưu danh sách `(id, mã cũ)` của đề/góp ý sẽ đổi vào tệp ngoài repo → xin dòng duyệt riêng → áp `521` (**áp `521` là chạy luôn phần điền dữ liệu cũ** khối `6a, 6b, 6c`: đổi mã các đề Listening đã cất đang trùng mã sang `-V<n>`, đổi mã góp ý theo lượt làm, ẩn bản cũ và bản chép cho kỳ thi khỏi kho đề admin; bỏ qua đề Listening thuộc `content_package_id`) → kiểm quyền `anon`/`authenticated` bị từ chối và `fn_admin_exam_content_page_ids`.
- V2: chỉ merge sau khi V1 đã áp trên staging; kiểm tra trước mọi nơi chấm/chữa Reading có tra đề theo `test_id` chữ hay không; Thanh tra thử với đề giả.
- V3: merge sau V2; xác nhận thẻ Lịch sử, `"Dùng lại bản này"`, và `list_exam_content` (loại `old`/`exam_copy`, giữ đề chưa có dòng `content_versions`).

## Production

- Chạy câu đếm trước và lưu danh sách `(id, mã cũ)` của đề và góp ý sẽ đổi vào tệp ngoài repo, rồi mới xin dòng duyệt riêng của anh Andy.
- Áp `521` là chạy luôn phần điền dữ liệu cũ (khối `6a, 6b, 6c`); dòng mơ hồ để ngoài và in danh sách, không đoán.

## Rollback and repair

- **V1:** chạy `backend/migrations/rollback/521_content_versions.sql` (chỉ dựng lại hàm trang và bỏ hai bảng, ba hàm). **Mã và góp ý đã đổi KHÔNG tự trở lại.** Trước khi áp, lưu danh sách `(id, mã cũ)` của đề và góp ý sẽ đổi vào tệp ngoài repo; muốn trả mã thì dùng tệp đó.
- **Sau khi V2 đã chạy:** tệp hoàn lại `521` chỉ dùng khi V2 chưa lên môi trường đó. Sau V2: lùi mã V2 trước, và **không bỏ hai bảng khi chưa sao lưu** (làm vậy mất lịch sử và làm hỏng nhập đề).
- **V2 / V3:** revert PR ứng dụng tương ứng; dữ liệu lịch sử đã ghi không bị xoá tự động.

## Observability

- Theo dõi mã lỗi `409` từ `fn_replace_content_version(...)` và lỗi ghi `content_change_log` (không log nội dung đáp án `before` hay PII học viên).
- Báo cáo số lượng bản ghi mơ hồ bỏ qua trong bước backfill để rà thủ công.
