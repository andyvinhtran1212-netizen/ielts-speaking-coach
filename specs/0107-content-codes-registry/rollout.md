# Rollout and rollback

## Preconditions

- `CONTENTCODES-0107` (và `CONTENTBATCH-0087` trước bước hợp nhất lô) phải được anh Andy duyệt chính thức trên `staging` trước khi mở PR cài đặt.
- Giữ lệnh tạm dừng nhập lô lớn (`D-029` điểm 4) cho tới khi hoàn tất sổ mã + validator (`T002`), dọn dữ liệu `D1–D7` (`T003`), migration việc 4 (`T004`) và hợp đồng ghi lô việc 5 (`T005`).
- Kiểm tra danh sách số migration trong `backend/migrations/register.tsv` trước khi viết migration việc 4 (lấy từ dải `RESERVE` sau `516`, dự kiến `517+` theo `MIGNUM-0058`).

## Staging

- **Bước 1 (`T002`):** Đưa `backend/content/code_registry.json` và validator dùng chung lên `staging`; xác minh CI `Tests` và toàn bộ `--dry-run` 4 kỹ năng pass (kể cả ca có phần con `draft` theo `D-031`).
- **Bước 2 (`T003` bản nháp thử nghiệm nếu có dữ liệu tương ứng):** Chạy thử kịch bản gộp/phiên bản `D1–D7` trên Staging DB trước khi chạy lô được Andy duyệt trên Production.
- **Bước 3 (`T004`):** Áp migration việc 4 (`+ K-D29-2b`) lên Staging DB dưới `pg_advisory_lock(173204, 1)` + ghi `_schema_migrations`, chạy test PG17 + backfill check (`0` dòng NULL `code`), rồi bấm thử live luồng Speaking `topic_id` và admin đọc mã trên `https://staging.averlearning.com` (`D-021`).

## Production

- Mọi lô sửa dữ liệu `D1, D2, D4, D6, D7` trên Production (`huwsmtubwulikhlmcirx`) đều phải trình anh Andy danh sách dòng cụ thể (`id`, `code`, giá trị trước/sau, cách hoàn lại) và chờ Andy duyệt từng lô (`D-030`).
- Chỉ áp migration việc 4 lên Production sau khi `D1–D7` đã sạch và kiểm lại số đếm trùng = `0`, dưới `pg_advisory_lock(173204, 1)` kèm phê duyệt Red Zone từ Andy (`D-013`, `D-015`).

## Rollback and repair

- **Validator & Sổ mã (`T002`):** Không sửa DB, revert PR nếu có chặn nhầm; dữ liệu không bị ảnh hưởng.
- **Lô dữ liệu (`T003`):** Mỗi lô `D1/D2/D4/D6/D7` bắt buộc có bản sao lưu trước/sau (`archived` / `is_active` / ánh xạ hợp nhất `canonical_code`), không `DELETE` cứng nên có thể khôi phục nguyên trạng bằng script hoàn lại của từng lô.
- **Migration việc 4 (`T004`):** Giữ bảng `content_code_aliases` và các cột cũ trong cửa sổ chuyển tiếp để code cũ tiếp tục đọc được; mọi cột/ràng buộc mới có `rollback/NNN_*.sql` đi kèm và chỉ bật `NOT NULL`/`UNIQUE` sau bước backfill kiểm đạt.

## Observability

- Log rõ ở bước `--dry-run` và `--import`: mã lô (`BATCH-YYYYMMDD-NN`), số mục khớp theo `code`, số mục giải qua `content_code_aliases`, số cảnh báo `D-031` được bỏ qua đúng luật (không log email/PII học viên).
- Log backend Speaking khi gặp phiên lịch sử thiếu `topic_id` dùng fallback tương thích ngược để theo dõi độ phủ dữ liệu sau migration.
