# Rollout and rollback

## Preconditions

- Spec được duyệt, mã đã Phản biện soát, bản 6/1/2027 đã lên xong.

## Staging

1. Merge mã với cờ tắt; kiểm các đường mới trả 404 trên cơ sở dữ liệu chưa có migration.
2. Đọc `pg_policies` của `storage.objects`. Andy gõ dòng áp migration; áp có khoá advisory.
3. Andy hoặc điều phối (theo quyền biến staging hiện hành) duyệt bật cờ; bấm thử bằng tệp mẫu.

## Production

- Áp migration, bật cờ: mỗi việc một dòng riêng của Andy. Cấp quyền cho một tài khoản thử trước khi cấp cho giáo viên.

## Rollback and repair

- Tắt cờ là đóng toàn bộ. Dữ liệu và tệp giữ nguyên.
- Tệp hoàn lại từ chối chạy khi còn gói, còn dòng quyền, còn sổ hoặc còn object trong bucket.

## Observability

- Log cảnh báo khi: không đọc được quyền, ghi sổ lỗi, ký URL lỗi, dọn object cũ lỗi. Log không chứa URL ký, tên tệp hay email.
