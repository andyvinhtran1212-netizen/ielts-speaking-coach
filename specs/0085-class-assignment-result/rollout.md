# Rollout and rollback (rà soát 30/12/2026 — Mục 1351)

## Preconditions

- Spec đã chuyển `status: approved` (`D-1884`, `1417`) trong phạm vi thu hẹp đã duyệt.
- Hai nhánh phụ thuộc **chưa vào `staging`** tại mốc `da48cc26f`:
  - `712` (`feat/712-lesson-report-p4` @ `e4977fc97dc6c4040db165f1a8e66cea55a9526d`)
  - `752` (`b678074d8d54088acd4d6ea9d4e5ff59de89e1b5`, `COURSETESTRELEASE-0082`)
- Phải đọc lại các tệp dẫn chiếu của `712` và `752` ngay sau khi hai nhánh merge vào `staging`.
- Số migration `443`, `444` hiện chưa có dòng trong `register.tsv` nhưng **ghi `"xin số"`** — không tự lấy số khi chưa được cấp.

## Staging

- T026 (`AssignDrawer`): 0 migration, phát hành sau cờ `ADMIN_FRAME_V2` trên staging.
- Delta T027/T028: chỉ triển khai sau khi `712` đã ở staging và có quyết định về migration (`"xin số"` hay dùng lại `1346`).
- T030 backend: theo rollout của `COURSETESTRELEASE-0082` (`752`).

## Production

- Chỉ qua PR `staging → main` có duyệt riêng. Mọi cờ giao diện mới giữ tắt ở production tới khi nghiệm thu xong trên staging.

## Rollback and repair

- T026 (`AssignDrawer`): gỡ PR hoặc tắt cờ `ADMIN_FRAME_V2`.
- Delta T027/T028: tắt cờ `assignment_result_v2` để quay về màn cũ.

## Observability

- Cờ `ADMIN_FRAME_V2` và `assignment_result_v2` giữ tắt ở production cho tới khi nghiệm thu xong trên staging.
- Log nhắc bài (`assignment_remind`) chỉ ghi số lượng, không ghi email hay nội dung cá nhân.
